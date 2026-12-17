// ============================================
// THE FRONT NYC — Data Layer
// ============================================
// Intercepts localStorage so existing app.js code automatically
// syncs with Supabase. On load, pulls all data from Supabase
// into localStorage so the app renders with shared data.

var SUPABASE_URL = 'https://ygptkypwptsrnkwwqiox.supabase.co';
var SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InlncHRreXB3cHRzcm5rd3dxaW94Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzQ4OTE4NTQsImV4cCI6MjA5MDQ2Nzg1NH0.UWnRGzOxQr39Eh8nA37Peo_BOwrn_kOwbk3X0hnQyZc';

var _sb = null;
var _sbReady = false;
// Expose readiness so other modules (tracker.js etc.) can avoid acting on stale local data
window._sbReady = false;
window._sbPullDone = false;

// Keys that should NOT be synced to Supabase (local-only)
var LOCAL_ONLY_KEYS = ['_boh_auth', 'ws_theme', 'loglevel'];

function _initSB() {
  if (_sb) return _sb;
  if (!window.supabase) return null;
  try {
    _sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
    _sbReady = true;
    window._sbReady = true;
    console.log('[data] Supabase connected');
    return _sb;
  } catch (e) {
    console.error('[data] Supabase init failed:', e);
    return null;
  }
}

// ── On page load: pull ALL kv_store rows into localStorage ──
// This is the key bridge: Supabase is the source of truth,
// localStorage is just a fast local cache that app.js reads from.

// Strip base64 photos from vendor arrays to prevent localStorage bloat.
// Photos should be URLs (Supabase Storage), not inline data.
var VENDOR_KEYS = ['popup_vendors_v1', 'front_vendors_v1'];
function _stripBase64Photos(key, val) {
  if (VENDOR_KEYS.indexOf(key) < 0) return val;
  var arr = typeof val === 'string' ? JSON.parse(val) : val;
  if (!Array.isArray(arr)) return val;
  arr.forEach(function(v) {
    if (v.photos && Array.isArray(v.photos)) {
      v.photos = v.photos.filter(function(p) { return p && !p.startsWith('data:'); });
    }
  });
  return arr;
}

function _safeSetItem(key, value) {
  var str = typeof value === 'string' ? value : JSON.stringify(value);
  try {
    _origSetItem.call(localStorage, key, str);
    return true;
  } catch(e) {
    console.warn('[data] localStorage full writing ' + key + ', clearing and retrying');
    // Clear this key first
    try { localStorage.removeItem(key); } catch(e2) {}
    // Clear large caches and old snapshots to make room
    try { localStorage.removeItem('popup_visual_imgs_v1'); } catch(e2) {}
    // Clear snapshot keys (they're just backups)
    try {
      var keysToRemove = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf('__snap_') >= 0) keysToRemove.push(k);
      }
      keysToRemove.forEach(function(k) { localStorage.removeItem(k); });
      if (keysToRemove.length) console.log('[data] Cleared ' + keysToRemove.length + ' snapshot keys to free space');
    } catch(e2) {}
    try {
      _origSetItem.call(localStorage, key, str);
      return true;
    } catch(e2) {
      console.error('[data] Still cannot write ' + key + ' after clearing, skipping');
      return false;
    }
  }
}

function _pullAllData() {
  var sb = _initSB();
  if (!sb) { console.warn('[data] No Supabase, using localStorage only'); return Promise.resolve(); }

  return sb.from('kv_store').select('key,value').not('key', 'like', '%__snap_%').then(function(res) {
    if (res.error) {
      console.error('[data] Pull failed:', res.error);
      return;
    }
    var count = 0;
    var pulledKeys = [];
    (res.data || []).forEach(function(row) {
      var val = row.value;

      // Strip base64 photos before writing to localStorage
      if (VENDOR_KEYS.indexOf(row.key) >= 0) {
        val = _stripBase64Photos(row.key, val);
      }

      // Supabase is the source of truth on initial pull.
      // Only merge sold counts upward (never lose a sold mark), but
      // always prefer remote for everything else (web statuses, descriptions, etc.)
      if (row.key === 'popup_inv_new_v1') {
        var localStr = _origGetItem.call(localStorage, row.key);
        if (localStr) {
          try {
            var localData = JSON.parse(localStr);
            var remoteData = typeof val === 'string' ? JSON.parse(val) : val;
            // Start with remote as base, only pull sold counts up from local
            if (remoteData && remoteData.vendors && localData && localData.vendors) {
              var localMap = {};
              localData.vendors.forEach(function(lv) { localMap[lv.vendorId] = lv; });
              remoteData.vendors.forEach(function(rv) {
                var lv = localMap[rv.vendorId];
                if (!lv) return;
                (rv.items || []).forEach(function(rItem) {
                  if (!rItem || !rItem.id) return;
                  var lItem = (lv.items || []).find(function(li) { return li && li.id === rItem.id; });
                  if (!lItem) return;
                  // Pull sold counts up (never down) from local
                  ['sold', 'cherrySold', 'onlineSold'].forEach(function(f) {
                    if ((lItem[f] || 0) > (rItem[f] || 0)) rItem[f] = lItem[f];
                  });
                  // Same for sized items
                  if (rItem.sizes && lItem.sizes) {
                    rItem.sizes.forEach(function(rSz, si) {
                      var lSz = lItem.sizes[si];
                      if (!lSz) return;
                      ['sold', 'cherrySold', 'onlineSold'].forEach(function(f) {
                        if ((lSz[f] || 0) > (rSz[f] || 0)) rSz[f] = lSz[f];
                      });
                    });
                  }
                });
              });
            }
            val = remoteData;
          } catch(e) { /* use remote as-is */ }
        }
      }
      var str = typeof val === 'string' ? val : JSON.stringify(val);
      if (_safeSetItem(row.key, str)) {
        pulledKeys.push(row.key);
        count++;
      }
    });
    console.log('[data] Pulled ' + count + ' keys from Supabase');
    // Notify any listeners that all keys are fresh from server
    pulledKeys.forEach(function(k) {
      window.dispatchEvent(new CustomEvent('kv-updated', { detail: { key: k, source: 'pull' } }));
    });
  });
}

// ── Intercept localStorage.setItem to sync writes to Supabase ──

var _origSetItem = localStorage.setItem;
var _origGetItem = localStorage.getItem;

// Debounce writes to Supabase (batch rapid edits)
var _writeQueue = {};
var _writeTimer = null;
var _flushInProgress = false;
var _flushAgain = false;
// Track last local write time per key — polling won't overwrite for 5s after a local edit
var _lastLocalWrite = {};

// Track which vendorIds were modified locally so we can do surgical merges
var _modifiedVendorIds = {};
// Track specific field-level edits: { vendorId: { itemId: { field: value }, _vendor: { field: value } } }
var _fieldEdits = {};

function _flushWrites() {
  // Serialize: if a flush is already in progress, mark for retry after it completes
  if (_flushInProgress) {
    _flushAgain = true;
    return;
  }
  _flushInProgress = true;

  var sb = _initSB();
  if (!sb) { _flushInProgress = false; return; }

  var rows = [];
  Object.keys(_writeQueue).forEach(function(key) {
    var raw = _writeQueue[key];
    // Try to parse as JSON for JSONB column, fallback to string
    var val;
    try { val = JSON.parse(raw); } catch(e) { val = raw; }
    rows.push({ key: key, value: val });
  });
  _writeQueue = {};

  if (rows.length === 0) { _flushInProgress = false; return; }

  // Separate mergeable keys (read-merge-write) from plain keys (direct upsert)
  var invRow = rows.find(function(r) { return r.key === 'popup_inv_new_v1'; });
  var mergeableRows = rows.filter(function(r) { return r.key !== 'popup_inv_new_v1' && MERGEABLE_KEYS.indexOf(r.key) >= 0; });
  var plainRows = rows.filter(function(r) { return r.key !== 'popup_inv_new_v1' && MERGEABLE_KEYS.indexOf(r.key) < 0; });

  // --- Inventory: field-level merge-write (existing logic) ---
  var invPromise = Promise.resolve();
  if (invRow && invRow.value && invRow.value.vendors) {
    var modVids = Object.keys(_modifiedVendorIds);
    var edits = JSON.parse(JSON.stringify(_fieldEdits));
    _modifiedVendorIds = {};
    _fieldEdits = {};
    if (modVids.length > 0) {
      // Read current from Supabase, apply only our field-level changes, write back
      invPromise = sb.from('kv_store').select('value').eq('key', 'popup_inv_new_v1').single().then(function(readRes) {
        if (readRes.error || !readRes.data) {
          return sb.from('kv_store').upsert([invRow], { onConflict: 'key' });
        }
        var remote = readRes.data.value;
        if (!remote || !remote.vendors) {
          return sb.from('kv_store').upsert([invRow], { onConflict: 'key' });
        }
        var localMap = {};
        invRow.value.vendors.forEach(function(v) { localMap[v.vendorId] = v; });

        remote.vendors = remote.vendors.map(function(rv) {
          var vid = String(rv.vendorId);
          if (modVids.indexOf(vid) < 0) return rv;

          var vendorEdits = edits[vid];
          if (vendorEdits) {
            // Apply vendor-level field edits
            if (vendorEdits._vendor) {
              Object.keys(vendorEdits._vendor).forEach(function(f) {
                rv[f] = vendorEdits._vendor[f];
              });
            }
            // Apply item-level field edits
            Object.keys(vendorEdits).forEach(function(iid) {
              if (iid === '_vendor') return;
              var itemEdits = vendorEdits[iid];
              // Find matching item in remote
              var rItem = (rv.items || []).find(function(ri) { return ri && (ri.id === iid || ('idx_' + (rv.items || []).indexOf(ri)) === iid); });
              if (rItem) {
                Object.keys(itemEdits).forEach(function(f) {
                  rItem[f] = itemEdits[f];
                });
              }
            });
            rv._modified = new Date().toISOString();
          } else {
            // No field-level tracking — replace entire vendor (fallback)
            if (localMap[rv.vendorId]) return localMap[rv.vendorId];
          }
          return rv;
        });

        // Add any new vendors that only exist locally
        invRow.value.vendors.forEach(function(lv) {
          if (!remote.vendors.some(function(rv) { return rv.vendorId === lv.vendorId; })) {
            remote.vendors.push(lv);
          }
        });
        console.log('[data] Field-merge-writing ' + modVids.length + ' vendors (' + Object.keys(edits).length + ' with field tracking) to Supabase');
        return sb.from('kv_store').upsert([{ key: 'popup_inv_new_v1', value: remote }], { onConflict: 'key' });
      });
    } else {
      invPromise = sb.from('kv_store').upsert([invRow], { onConflict: 'key' });
    }
  }

  // --- Other mergeable keys: read-merge-write to avoid last-write-wins ---
  var mergePromises = mergeableRows.map(function(row) {
    return sb.from('kv_store').select('value').eq('key', row.key).single().then(function(readRes) {
      if (readRes.error || !readRes.data) {
        // No remote value yet — just write ours
        return sb.from('kv_store').upsert([row], { onConflict: 'key' });
      }
      var remoteVal = readRes.data.value;
      var localStr = JSON.stringify(row.value);
      var merged = _mergeKey(row.key, localStr, remoteVal);
      console.log('[data] Read-merge-write for ' + row.key);
      return sb.from('kv_store').upsert([{ key: row.key, value: merged }], { onConflict: 'key' });
    });
  });

  // --- Plain (non-mergeable) keys: direct upsert ---
  var plainPromise = plainRows.length > 0
    ? sb.from('kv_store').upsert(plainRows, { onConflict: 'key' })
    : Promise.resolve({ error: null });

  console.log('[data] Flushing ' + rows.length + ' keys to Supabase:', rows.map(function(r){ return r.key; }));
  Promise.all([invPromise, plainPromise].concat(mergePromises)).then(function(results) {
    // Check for errors in either promise
    var err = null;
    results.forEach(function(r) { if (r && r.error) err = r.error; });
    var res = { error: err };
    if (res.error) {
      console.error('[data] Sync error:', res.error.message, res.error);
      // Re-queue failed writes for retry
      rows.forEach(function(r) { _writeQueue[r.key] = JSON.stringify(r.value); });
      // Show visual warning
      var warn = document.getElementById('sync-warning');
      if (!warn) {
        warn = document.createElement('div');
        warn.id = 'sync-warning';
        warn.style.cssText = 'position:fixed;top:10px;right:10px;background:#e07070;color:#fff;padding:10px 16px;border-radius:6px;font-family:DM Mono,monospace;font-size:11px;z-index:9999;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,0.3)';
        warn.textContent = '⚠ Changes not synced — click to retry';
        warn.onclick = function() { _flushWrites(); warn.remove(); };
        document.body.appendChild(warn);
      }
      // Auto-retry in 5s
      _flushInProgress = false;
      setTimeout(_flushWrites, 5000);
      return;
    }
    console.log('[data] Successfully synced ' + rows.length + ' keys to Supabase');
    // Clear warning if it exists
    var warn = document.getElementById('sync-warning');
    if (warn) warn.remove();
    // Daily snapshot: for any critical key we just wrote, mirror to a dated snapshot row.
    // Caps automatically because the key includes YYYY-MM-DD (one snapshot per day, max).
    var SNAPSHOT_KEYS = ['tracker_data_v1', 'pl_data_v1', 'front_bp_v1', 'popup_vendors_v1', 'front_vendors_v1', 'popup_inv_new_v1', 'popup_graphic_scope_v1', 'overview_tasks_v1', 'vendor_todos_v1'];
    var today = new Date().toISOString().slice(0, 10);
    var snapRows = [];
    rows.forEach(function(r) {
      if (SNAPSHOT_KEYS.indexOf(r.key) >= 0) {
        snapRows.push({ key: r.key + '__snap_' + today, value: r.value });
      }
    });
    if (snapRows.length) {
      sb.from('kv_store').upsert(snapRows, { onConflict: 'key' }).then(function(sres) {
        if (sres.error) console.warn('[data] Snapshot write failed:', sres.error.message);
      });
    }
    _flushInProgress = false;
    if (_flushAgain) {
      _flushAgain = false;
      setTimeout(_flushWrites, 100);
    }
  }).catch(function() {
    _flushInProgress = false;
    if (_flushAgain) {
      _flushAgain = false;
      setTimeout(_flushWrites, 1000);
    }
  });
}

// Track locally-edited vendor IDs so realtime doesn't overwrite them before sync
var _localEditedIds = {};  // key -> Set of vendor ids edited locally
var _localEditClearTimers = {};

function _markLocalEdit(key, vendorId) {
  if (!_localEditedIds[key]) _localEditedIds[key] = {};
  _localEditedIds[key][vendorId] = Date.now();
  // Clear after 5 seconds (enough time for Supabase roundtrip)
  if (_localEditClearTimers[key + '_' + vendorId]) clearTimeout(_localEditClearTimers[key + '_' + vendorId]);
  _localEditClearTimers[key + '_' + vendorId] = setTimeout(function() {
    if (_localEditedIds[key]) delete _localEditedIds[key][vendorId];
  }, 5000);
}

localStorage.setItem = function(key, value) {
  // For vendor keys, strip any base64 photos before saving to localStorage
  var cleanValue = value;
  if (VENDOR_KEYS.indexOf(key) >= 0) {
    try {
      var cleaned = _stripBase64Photos(key, value);
      cleanValue = typeof cleaned === 'string' ? cleaned : JSON.stringify(cleaned);
      // Track which vendor IDs were edited by comparing with previous
      var prev = _origGetItem.call(localStorage, key);
      if (prev) {
        var prevArr = JSON.parse(prev);
        var newArr = typeof cleaned === 'string' ? JSON.parse(cleaned) : cleaned;
        if (Array.isArray(prevArr) && Array.isArray(newArr)) {
          var prevMap = {};
          prevArr.forEach(function(v) { if (v && v.id) prevMap[v.id] = JSON.stringify(v); });
          newArr.forEach(function(v) {
            if (v && v.id && prevMap[v.id] && prevMap[v.id] !== JSON.stringify(v)) {
              _markLocalEdit(key, v.id);
            }
            if (v && v.id && !prevMap[v.id]) {
              _markLocalEdit(key, v.id);
            }
          });
        }
      }
    } catch(e) { /* use original */ }
  }

  // Track which inventory vendors were modified BEFORE writing to localStorage
  // (must compare against previous localStorage value before overwriting it)
  if (key === 'popup_inv_new_v1') {
    try {
      var prev = _origGetItem.call(localStorage, key);
      if (prev) {
        var prevInv = JSON.parse(prev);
        var newInv = JSON.parse(cleanValue);
        if (prevInv.vendors && newInv.vendors) {
          var prevVMap = {};
          prevInv.vendors.forEach(function(v) { prevVMap[v.vendorId] = JSON.stringify(v); });
          newInv.vendors.forEach(function(v) {
            if (!prevVMap[v.vendorId] || prevVMap[v.vendorId] !== JSON.stringify(v)) {
              _modifiedVendorIds[String(v.vendorId)] = true;
            }
          });
        }
      } else {
        var newInv2 = JSON.parse(cleanValue);
        if (newInv2.vendors) newInv2.vendors.forEach(function(v) { _modifiedVendorIds[String(v.vendorId)] = true; });
      }
    } catch(e) {}
  }

  // Write to real localStorage with quota safety
  _safeSetItem(key, cleanValue);

  // Skip local-only keys
  if (LOCAL_ONLY_KEYS.indexOf(key) >= 0) return;
  if (key.charAt(0) === '_') return; // internal keys

  // Block inventory writes to Supabase until initial pull is done (max 10s).
  if (key === 'popup_inv_new_v1' && !window._sbPullDone) {
    if (!window._sbPullTimeout) {
      window._sbPullTimeout = setTimeout(function() {
        if (!window._sbPullDone) {
          console.warn('[data] Pull timed out after 10s — unblocking writes');
          window._sbPullDone = true;
        }
      }, 10000);
    }
    console.log('[data] Blocked early inventory write to Supabase (pull not done yet)');
    return;
  }

  // Queue write to Supabase (send cleaned value)
  _lastLocalWrite[key] = Date.now();
  _writeQueue[key] = cleanValue;
  if (_writeTimer) clearTimeout(_writeTimer);
  _writeTimer = setTimeout(_flushWrites, 1000); // batch rapid edits together
};

// ── Merge logic for array-based keys (vendors, etc.) ──
// Instead of last-write-wins, merge by item id so neither founder's additions get lost.
var MERGEABLE_KEYS = ['popup_vendors_v1', 'front_vendors_v1', 'popup_inv_new_v1', 'pl_data_v1'];

function _mergeArrayById(localArr, remoteArr, key) {
  if (!Array.isArray(localArr) || !Array.isArray(remoteArr)) return remoteArr;
  var remoteMap = {};
  remoteArr.forEach(function(item) { if (item && item.id) remoteMap[item.id] = item; });
  var localMap = {};
  localArr.forEach(function(item) { if (item && item.id) localMap[item.id] = item; });
  var localEdits = _localEditedIds[key] || {};

  // Build merged list: use remote order as base
  var merged = remoteArr.map(function(item) {
    // If this vendor was recently edited locally, keep LOCAL version (it hasn't synced yet)
    if (item && item.id && localEdits[item.id] && localMap[item.id]) {
      return localMap[item.id];
    }
    return item;
  });
  // Add any local-only items (new vendors not yet in remote)
  localArr.forEach(function(item) {
    if (item && item.id && !remoteMap[item.id]) {
      merged.push(item);
    }
  });
  return merged;
}

function _mergeInvItem(localItem, remoteItem) {
  // For each item, take the version with the higher sold count to prevent
  // sold marks from being lost during sync. Sold counts only go up.
  var lSold = 0, rSold = 0;
  if (localItem.sizes && localItem.sizes.length) {
    localItem.sizes.forEach(function(sz) { lSold += (sz.sold || 0); });
  } else { lSold = localItem.sold || 0; }
  if (remoteItem.sizes && remoteItem.sizes.length) {
    remoteItem.sizes.forEach(function(sz) { rSold += (sz.sold || 0); });
  } else { rSold = remoteItem.sold || 0; }
  // Start with whichever has more sold, then merge in any fields the other has
  var winner = lSold >= rSold ? JSON.parse(JSON.stringify(localItem)) : JSON.parse(JSON.stringify(remoteItem));
  var loser = lSold >= rSold ? remoteItem : localItem;
  // If loser has a more recent name update, use its name
  if (loser._nameUpdated && (!winner._nameUpdated || loser._nameUpdated > winner._nameUpdated)) {
    winner.name = loser.name;
    winner._nameUpdated = loser._nameUpdated;
  }
  // Preserve photo URLs from either side (don't lose uploaded photos)
  if (!winner.photo && loser.photo) winner.photo = loser.photo;
  // Preserve onFloor from either side
  if (loser.onFloor && !winner.onFloor) winner.onFloor = loser.onFloor;
  // Preserve web fields and item detail fields — keep non-empty value from either side
  ['webCare','webDescription','webMaterials','webSizeDetails','webNotes','webStatus','webImageStatus','webPhotoDone','unpaidBy','keepingForSale','soldDates','soldDate','_nameUpdated','dimensions','description','material','care','packaging','notes','category'].forEach(function(f) {
    if (loser[f] && !winner[f]) winner[f] = loser[f];
  });
  return winner;
}

function _mergeInvNew(local, remote) {
  if (!local || !remote) return remote || local;
  if (!local.vendors || !remote.vendors) return remote || local;

  // Build maps by vendorId
  var remoteMap = {};
  remote.vendors.forEach(function(v) { remoteMap[v.vendorId] = v; });
  var localMap = {};
  local.vendors.forEach(function(v) { localMap[v.vendorId] = v; });

  // Remote (Supabase) is the source of truth.
  // Only keep local vendor data if it was edited in the last few seconds
  // (tracked by _localEditedIds). Otherwise, remote wins.
  var merged = [];
  var allVids = {};
  var localEdits = _localEditedIds['popup_inv_new_v1'] || {};

  // Start with all remote vendors
  remote.vendors.forEach(function(rv) {
    allVids[rv.vendorId] = true;
    var lv = localMap[rv.vendorId];
    if (!lv) { merged.push(JSON.parse(JSON.stringify(rv))); return; }

    // If this vendor was just edited locally (within 5s), keep local to avoid overwriting in-flight changes
    if (localEdits[rv.vendorId]) {
      merged.push(JSON.parse(JSON.stringify(lv)));
      return;
    }

    // Otherwise remote wins — but merge in sold counts and web fields from local
    var winner = JSON.parse(JSON.stringify(rv));
    // Merge vendor-level web fields (keep non-empty from either side)
    ['webDesignerInfo','webStatus','webImageStatus'].forEach(function(f) {
      if (lv[f] && !winner[f]) winner[f] = lv[f];
    });
    (winner.items || []).forEach(function(rItem) {
      if (!rItem || !rItem.id) return;
      var lItem = (lv.items || []).find(function(li) { return li && li.id === rItem.id; });
      if (!lItem) return;
      // Pull sold counts up (never lose a sale)
      ['sold', 'cherrySold', 'onlineSold'].forEach(function(f) {
        if ((lItem[f] || 0) > (rItem[f] || 0)) rItem[f] = lItem[f];
      });
      if (rItem.sizes && lItem.sizes) {
        rItem.sizes.forEach(function(rSz, si) {
          var lSz = lItem.sizes[si];
          if (!lSz) return;
          ['sold', 'cherrySold', 'onlineSold'].forEach(function(f) {
            if ((lSz[f] || 0) > (rSz[f] || 0)) rSz[f] = lSz[f];
          });
        });
      }
      // Merge web/detail fields: keep non-empty from either side
      ['webCare','webDescription','webMaterials','webSizeDetails','webNotes','webStatus','webImageStatus','webPhotoDone','webName','dimensions','description','material','care','packaging','notes','category','onFloor','photo'].forEach(function(f) {
        if (lItem[f] && !rItem[f]) rItem[f] = lItem[f];
      });
      // For name, use the more recently updated one
      if (lItem._nameUpdated && (!rItem._nameUpdated || lItem._nameUpdated > rItem._nameUpdated)) {
        rItem.name = lItem.name;
        rItem._nameUpdated = lItem._nameUpdated;
      }
    });
    merged.push(winner);
  });

  // Add local-only vendors (new vendors not yet in remote)
  local.vendors.forEach(function(lv) {
    if (!allVids[lv.vendorId]) {
      merged.push(lv);
    }
  });
  return { vendors: merged };
}

function _mergePLData(local, remote) {
  // Merge who/subItems.who fields from local into remote (preserve purchased-by data)
  if (!remote || !remote.scenarios) return remote || local;
  if (!local || !local.scenarios) return remote;
  remote.scenarios.forEach(function(rScenario) {
    var lScenario = local.scenarios.find(function(s) { return s.id === rScenario.id; });
    if (!lScenario) return;
    // Merge fixedCosts who fields
    (rScenario.fixedCosts || []).forEach(function(rCost) {
      var lCost = (lScenario.fixedCosts || []).find(function(c) { return c.id === rCost.id; });
      if (!lCost) return;
      if (lCost.who && !rCost.who) rCost.who = lCost.who;
      // Merge sub-item who fields
      if (lCost.subItems && rCost.subItems) {
        rCost.subItems.forEach(function(rSub, si) {
          var lSub = lCost.subItems[si];
          if (lSub && lSub.who && !rSub.who) rSub.who = lSub.who;
        });
      }
      // If local has subItems but remote doesn't, preserve them
      if (lCost.subItems && lCost.subItems.length && (!rCost.subItems || !rCost.subItems.length)) {
        rCost.subItems = lCost.subItems;
        // Recalc amount from sub-items
        var total = 0;
        rCost.subItems.forEach(function(s) { total += (s.amount || 0); });
        if (total > 0) rCost.amount = total;
      }
    });
    // Merge cafeVariable who fields
    (rScenario.cafeVariable || []).forEach(function(rCv) {
      var lCv = (lScenario.cafeVariable || []).find(function(c) { return c.id === rCv.id; });
      if (!lCv) return;
      if (lCv.who && !rCv.who) rCv.who = lCv.who;
      if (lCv.subItems && rCv.subItems) {
        rCv.subItems.forEach(function(rSub, si) {
          var lSub = lCv.subItems[si];
          if (lSub && lSub.who && !rSub.who) rSub.who = lSub.who;
        });
      }
    });
  });
  return remote;
}

function _mergeTodos(local, remote) {
  // Merge vendor_todos_v1: union of todo lists per vendor, matched by text to avoid duplicates
  if (!remote || typeof remote !== 'object') return remote || local;
  if (!local || typeof local !== 'object') return remote;
  var merged = JSON.parse(JSON.stringify(remote));
  if (!merged.vendors) merged.vendors = {};
  var localVendors = local.vendors || {};

  // Preserve metadata fields from whichever side has the higher seed version
  if ((local._seedV || 0) > (merged._seedV || 0)) merged._seedV = local._seedV;

  Object.keys(localVendors).forEach(function(vendorName) {
    var localTodos = localVendors[vendorName];
    if (!Array.isArray(localTodos)) return;
    if (!merged.vendors[vendorName]) {
      // Vendor only exists locally — take all todos
      merged.vendors[vendorName] = localTodos;
      return;
    }
    var remoteTodos = merged.vendors[vendorName];
    // Build set of existing todo texts in remote for dedup
    var remoteTexts = {};
    remoteTodos.forEach(function(t) { if (t && t.text) remoteTexts[t.text] = true; });
    // Add any local todos whose text doesn't exist in remote
    localTodos.forEach(function(lt) {
      if (lt && lt.text && !remoteTexts[lt.text]) {
        merged.vendors[vendorName].push(lt);
      }
    });
    // For todos that exist on both sides, prefer the "done" state if either side marked it done
    remoteTodos.forEach(function(rt) {
      if (!rt || !rt.text) return;
      var localMatch = localTodos.find(function(lt) { return lt && lt.text === rt.text; });
      if (localMatch && localMatch.done && !rt.done) rt.done = localMatch.done;
    });
  });
  return merged;
}

function _mergeOverviewTasks(local, remote) {
  // Merge overview_tasks_v1: union of tasks per category, matched by text
  if (!remote || typeof remote !== 'object') return remote || local;
  if (!local || typeof local !== 'object') return remote;
  var merged = JSON.parse(JSON.stringify(remote));
  if (!merged.categories) merged.categories = {};
  var localCats = local.categories || {};
  Object.keys(localCats).forEach(function(cat) {
    var localTasks = localCats[cat];
    if (!Array.isArray(localTasks)) return;
    if (!merged.categories[cat]) {
      merged.categories[cat] = localTasks;
      return;
    }
    var remoteTexts = {};
    merged.categories[cat].forEach(function(t) { if (t && t.text) remoteTexts[t.text] = true; });
    localTasks.forEach(function(lt) {
      if (lt && lt.text && !remoteTexts[lt.text]) {
        merged.categories[cat].push(lt);
      }
    });
    // If either side marked done, keep done
    merged.categories[cat].forEach(function(rt) {
      if (!rt || !rt.text) return;
      var lMatch = localTasks.find(function(lt) { return lt && lt.text === rt.text; });
      if (lMatch && lMatch.done && !rt.done) rt.done = lMatch.done;
    });
  });
  return merged;
}

function _mergeKey(key, localStr, remoteVal) {
  if (MERGEABLE_KEYS.indexOf(key) < 0) return remoteVal;
  try {
    var local = JSON.parse(localStr);
    var remote = typeof remoteVal === 'string' ? JSON.parse(remoteVal) : remoteVal;
    if (key === 'popup_inv_new_v1') return _mergeInvNew(local, remote);
    if (key === 'pl_data_v1') return _mergePLData(local, remote);
    if (key === 'vendor_todos_v1') return _mergeTodos(local, remote);
    if (key === 'overview_tasks_v1') return _mergeOverviewTasks(local, remote);
    if (Array.isArray(local) && Array.isArray(remote)) return _mergeArrayById(local, remote, key);
  } catch(e) {}
  return remoteVal;
}

// ── Real-time: listen for changes from the other founder ──

function _startRealtime() {
  var sb = _initSB();
  if (!sb) return;

  sb.channel('kv-sync')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'kv_store' }, function(payload) {
      if (payload.new && payload.new.key) {
        var key = payload.new.key;
        // Ignore snapshot rows — they're just backups, not live data
        if (key.indexOf('__snap_') >= 0) return;
        var val = payload.new.value;

        // Strip base64 photos from vendor data
        if (VENDOR_KEYS.indexOf(key) >= 0) {
          val = _stripBase64Photos(key, val);
        }

        // For inventory: accept remote, but re-apply any pending local field edits on top
        if (key === 'popup_inv_new_v1') {
          var remoteInv = typeof val === 'string' ? JSON.parse(val) : val;
          if (remoteInv && remoteInv.vendors && Object.keys(_fieldEdits).length > 0) {
            // Re-apply our pending field edits on top of the remote data
            remoteInv.vendors.forEach(function(rv) {
              var vid = String(rv.vendorId);
              var vedits = _fieldEdits[vid];
              if (!vedits) return;
              if (vedits._vendor) {
                Object.keys(vedits._vendor).forEach(function(f) { rv[f] = vedits._vendor[f]; });
              }
              Object.keys(vedits).forEach(function(iid) {
                if (iid === '_vendor') return;
                var rItem = (rv.items || []).find(function(ri) { return ri && ri.id === iid; });
                if (rItem) {
                  Object.keys(vedits[iid]).forEach(function(f) { rItem[f] = vedits[iid][f]; });
                }
              });
            });
            console.log('[realtime] Applied pending field edits on top of remote inventory');
          }
          _safeSetItem(key, JSON.stringify(remoteInv));
          console.log('[realtime] Updated inventory from remote');
          window.dispatchEvent(new CustomEvent('kv-updated', { detail: { key: key, source: 'realtime' } }));
          return;
        }
        // For other mergeable keys, merge to preserve local-only additions
        if (MERGEABLE_KEYS.indexOf(key) >= 0) {
          var localStr = _origGetItem.call(localStorage, key);
          if (localStr) {
            var localClean = _stripBase64Photos(key, localStr);
            var merged = _mergeKey(key, JSON.stringify(localClean), val);
            var mergedStr = JSON.stringify(merged);
            _safeSetItem(key, mergedStr);
            console.log('[realtime] Merged:', key);
            window.dispatchEvent(new CustomEvent('kv-updated', { detail: { key: key, source: 'realtime' } }));
            return;
          }
        }

        var str = typeof val === 'string' ? val : JSON.stringify(val);
        _safeSetItem(key, str);
        console.log('[realtime] Updated:', key);
        // Notify listeners (tracker, brand, etc.) that this key changed remotely
        window.dispatchEvent(new CustomEvent('kv-updated', { detail: { key: key, source: 'realtime' } }));
      }
    })
    .subscribe(function(status, err) {
      console.log('[realtime] Subscription status:', status);
      if (err) console.error('[realtime] Subscription error:', err);
      if (status === 'CHANNEL_ERROR') {
        console.error('[realtime] Channel error — Realtime may not be enabled on kv_store table. Enable it in Supabase Dashboard → Database → Replication.');
      }
    });
}

// ── Poll for collaborative data changes (realtime can't handle large payloads) ──
function _startPolling() {
  var sb = _initSB();
  if (!sb) return;
  setInterval(function() {
    // Don't poll while a flush is in progress or writes are pending
    if (_flushInProgress) return;
    if (Object.keys(_writeQueue).length > 0) return;
    // Fetch all non-snapshot keys in one query
    sb.from('kv_store').select('key,value').not('key', 'like', '%__snap_%').then(function(res) {
      if (res.error || !res.data) return;
      res.data.forEach(function(row) {
        var key = row.key;
        // Skip keys that were edited locally in the last 5 seconds
        if (_lastLocalWrite[key] && (Date.now() - _lastLocalWrite[key]) < 5000) return;
        var remote = row.value;
        var localStr = _origGetItem.call(localStorage, key);

        // --- Inventory: special handling with field-edit preservation ---
        if (key === 'popup_inv_new_v1') {
          if (!localStr) return;
          var local = JSON.parse(localStr);
          if (!remote || !remote.vendors || !local || !local.vendors) return;
          var remoteModified = remote.vendors.map(function(v) { return v._modified || ''; }).join(',');
          var localModified = local.vendors.map(function(v) { return v._modified || ''; }).join(',');
          if (remoteModified === localModified) return; // No changes
          // Remote has changes — apply them, preserving our pending edits
          if (Object.keys(_fieldEdits).length > 0) {
            remote.vendors.forEach(function(rv) {
              var vid = String(rv.vendorId);
              var vedits = _fieldEdits[vid];
              if (!vedits) return;
              if (vedits._vendor) {
                Object.keys(vedits._vendor).forEach(function(f) { rv[f] = vedits._vendor[f]; });
              }
              Object.keys(vedits).forEach(function(iid) {
                if (iid === '_vendor') return;
                var rItem = (rv.items || []).find(function(ri) { return ri && ri.id === iid; });
                if (rItem) {
                  Object.keys(vedits[iid]).forEach(function(f) { rItem[f] = vedits[iid][f]; });
                }
              });
            });
          }
          _safeSetItem(key, JSON.stringify(remote));
          console.log('[poll] Inventory updated from server');
          window.dispatchEvent(new CustomEvent('kv-updated', { detail: { key: key, source: 'realtime' } }));
          return;
        }

        // --- Other mergeable keys: compare and merge if changed ---
        if (MERGEABLE_KEYS.indexOf(key) >= 0) {
          var remoteStr = JSON.stringify(remote);
          if (localStr && localStr === remoteStr) return; // No changes
          if (localStr) {
            var localClean = VENDOR_KEYS.indexOf(key) >= 0 ? _stripBase64Photos(key, localStr) : localStr;
            var merged = _mergeKey(key, typeof localClean === 'string' ? localClean : JSON.stringify(localClean), remote);
            _safeSetItem(key, JSON.stringify(merged));
            console.log('[poll] Merged update for ' + key);
          } else {
            _safeSetItem(key, remoteStr);
            console.log('[poll] New key from server: ' + key);
          }
          window.dispatchEvent(new CustomEvent('kv-updated', { detail: { key: key, source: 'realtime' } }));
          return;
        }

        // --- Non-mergeable keys: update if changed ---
        var remoteStr2 = typeof remote === 'string' ? remote : JSON.stringify(remote);
        if (localStr !== remoteStr2) {
          _safeSetItem(key, remoteStr2);
          console.log('[poll] Updated from server: ' + key);
          window.dispatchEvent(new CustomEvent('kv-updated', { detail: { key: key, source: 'realtime' } }));
        }
      });
    });
  }, 5000); // Poll every 5 seconds
}

// ── Boot sequence ──
// 1. Init Supabase
// 2. Pull all data from Supabase into localStorage
// 3. Start realtime listener + inventory polling
// 4. App.js will then read from localStorage as usual

// ── Supabase Storage helpers for vendor photos ──
var PHOTO_BUCKET = 'vendor-photos';

function uploadVendorPhoto(file, vendorId) {
  var sb = _initSB();
  if (!sb) return Promise.reject(new Error('Supabase not available'));
  var ext = file.name ? file.name.split('.').pop() : 'jpg';
  var path = vendorId + '/' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.' + ext;
  return sb.storage.from(PHOTO_BUCKET).upload(path, file, {
    cacheControl: '3600',
    upsert: false
  }).then(function(res) {
    if (res.error) throw res.error;
    var urlRes = sb.storage.from(PHOTO_BUCKET).getPublicUrl(path);
    return urlRes.data.publicUrl;
  });
}

function deleteVendorPhoto(url) {
  var sb = _initSB();
  if (!sb) return Promise.resolve();
  // Extract path from public URL
  var marker = '/object/public/' + PHOTO_BUCKET + '/';
  var idx = url.indexOf(marker);
  if (idx === -1) return Promise.resolve(); // base64 or unknown format, skip
  var path = decodeURIComponent(url.slice(idx + marker.length));
  return sb.storage.from(PHOTO_BUCKET).remove([path]).then(function(res) {
    if (res.error) console.warn('[storage] delete error:', res.error);
  });
}

// Expose globally
window.uploadVendorPhoto = uploadVendorPhoto;
window.deleteVendorPhoto = deleteVendorPhoto;

// ── Migrate base64 vendor photos to Supabase Storage ──
function _migrateBase64Photos() {
  var sb = _initSB();
  if (!sb) return Promise.resolve();
  var keys = ['popup_vendors_v1', 'front_vendors_v1'];
  var migrated = 0;
  var promises = keys.map(function(key) {
    var raw = _origGetItem.call(localStorage, key);
    if (!raw) return Promise.resolve();
    var vendors;
    try { vendors = JSON.parse(raw); } catch(e) { return Promise.resolve(); }
    if (!Array.isArray(vendors)) return Promise.resolve();

    var photoPromises = [];
    vendors.forEach(function(v) {
      if (!v.photos || !Array.isArray(v.photos)) return;
      v.photos.forEach(function(photo, pi) {
        if (!photo || !photo.startsWith('data:')) return;
        // Convert base64 to blob and upload
        var p = fetch(photo).then(function(r) { return r.blob(); }).then(function(blob) {
          var path = (v.id || 'unknown') + '/migrated-' + pi + '-' + Date.now() + '.jpg';
          return sb.storage.from(PHOTO_BUCKET).upload(path, blob, {
            cacheControl: '3600', upsert: false
          }).then(function(res) {
            if (res.error) { console.warn('[migrate] upload failed:', res.error); return; }
            var urlRes = sb.storage.from(PHOTO_BUCKET).getPublicUrl(path);
            v.photos[pi] = urlRes.data.publicUrl;
            migrated++;
          });
        }).catch(function(err) { console.warn('[migrate] photo error:', err); });
        photoPromises.push(p);
      });
    });

    return Promise.all(photoPromises).then(function() {
      if (migrated > 0) {
        var updated = JSON.stringify(vendors);
        _origSetItem.call(localStorage, key, updated);
        // Sync to Supabase
        _writeQueue[key] = updated;
        if (_writeTimer) clearTimeout(_writeTimer);
        _writeTimer = setTimeout(_flushWrites, 500);
        console.log('[migrate] Migrated ' + migrated + ' base64 photos to Storage for ' + key);
      }
    });
  });
  return Promise.all(promises);
}

// ── Migrate base64 visual dropzone images to Supabase Storage ──
function _migrateVisualImgs() {
  var sb = _initSB();
  if (!sb) return Promise.resolve();
  var raw = _origGetItem.call(localStorage, 'popup_visual_imgs_v1');
  if (!raw) return Promise.resolve();
  var all;
  try { all = JSON.parse(raw); } catch(e) { return Promise.resolve(); }
  if (!all || typeof all !== 'object') return Promise.resolve();

  var migrated = 0;
  var promises = [];
  Object.keys(all).forEach(function(section) {
    var imgs = all[section];
    if (!Array.isArray(imgs)) return;
    imgs.forEach(function(im, idx) {
      if (!im.src || !im.src.startsWith('data:')) return;
      var p = fetch(im.src).then(function(r) { return r.blob(); }).then(function(blob) {
        var path = 'visual-' + section + '/' + Date.now() + '-' + idx + '.jpg';
        return sb.storage.from(PHOTO_BUCKET).upload(path, blob, { cacheControl: '3600', upsert: false }).then(function(res) {
          if (res.error) { console.warn('[migrate-visual] upload failed:', res.error); return; }
          var urlRes = sb.storage.from(PHOTO_BUCKET).getPublicUrl(path);
          im.src = urlRes.data.publicUrl;
          migrated++;
        });
      }).catch(function(err) { console.warn('[migrate-visual] error:', err); });
      promises.push(p);
    });
  });

  return Promise.all(promises).then(function() {
    if (migrated > 0) {
      var updated = JSON.stringify(all);
      _origSetItem.call(localStorage, 'popup_visual_imgs_v1', updated);
      _writeQueue['popup_visual_imgs_v1'] = updated;
      if (_writeTimer) clearTimeout(_writeTimer);
      _writeTimer = setTimeout(_flushWrites, 500);
      console.log('[migrate-visual] Migrated ' + migrated + ' base64 images to Storage');
    }
  });
}

// Flush any pending writes before the page unloads (prevents data loss on tab close / refresh)
window.addEventListener('beforeunload', function() {
  if (Object.keys(_writeQueue).length > 0) {
    var rows = [];
    Object.keys(_writeQueue).forEach(function(key) {
      var raw = _writeQueue[key];
      var val;
      try { val = JSON.parse(raw); } catch(e) { val = raw; }
      rows.push({ key: key, value: val });
    });
    _writeQueue = {};
    if (rows.length === 0) return;
    // Use fetch with keepalive so the request survives page close
    var url = SUPABASE_URL + '/rest/v1/kv_store';
    try {
      fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': SUPABASE_ANON_KEY,
          'Authorization': 'Bearer ' + SUPABASE_ANON_KEY,
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify(rows),
        keepalive: true
      });
      console.log('[data] Keepalive flush fired for ' + rows.length + ' keys on unload');
    } catch(e) {
      console.warn('[data] Keepalive flush failed, attempting normal flush');
      rows.forEach(function(r) { _writeQueue[r.key] = JSON.stringify(r.value); });
      _flushWrites();
    }
  }
});

(function() {
  _initSB();
  _pullAllData().then(function() {
    window._sbPullDone = true;
    _startRealtime();
    _startPolling();
    window.dispatchEvent(new Event('supabase-ready'));
    // Run photo migrations after data is loaded
    setTimeout(function() { _migrateBase64Photos(); _migrateVisualImgs(); }, 2000);
    // Legacy data fixes — skip entirely if already applied
    // These were one-time migrations that have already been applied to Supabase.
    // Running them repeatedly causes race conditions that overwrite live edits.
    var _legacyFixesApplied = localStorage.getItem('_legacyFixesDone_v2');
    if (!_legacyFixesApplied) {
    console.log('[data] Running legacy data fixes (one-time)');
    // Fix: Hadaikum shipping cost = $437.23 and clear double-counted extraPayments
    setTimeout(function() {
      try {
        var inv = JSON.parse(localStorage.getItem('popup_inv_new_v1'));
        if (inv && inv.vendors) {
          var hadaikum = inv.vendors.find(function(v) { return v.name && v.name.toLowerCase().indexOf('hadaikum') >= 0; });
          if (hadaikum && (hadaikum.shippingCost !== '437.23' || (hadaikum.extraPayments && hadaikum.extraPayments.length > 0))) {
            hadaikum.shippingCost = '437.23';
            hadaikum.shippingCoveredBy = 'us';
            hadaikum.extraPayments = [];
            localStorage.setItem('popup_inv_new_v1', JSON.stringify(inv));
            console.log('[data] Fixed Hadaikum shipping cost to $437.23');
          }
        }
      } catch(e) {}
    }, 3000);
    // Fix: Eventyr Princess Lock Necklace + Angel Blade Necklace — set qty = sold (avail 0)
    setTimeout(function() {
      try {
        var inv = JSON.parse(localStorage.getItem('popup_inv_new_v1'));
        if (inv && inv.vendors) {
          var evV = inv.vendors.find(function(v) { return (v.name||'').toLowerCase().indexOf('eventyr') >= 0; });
          if (evV) {
            var changed = false;
            evV.items.forEach(function(item) {
              var n = (item.name||'').toLowerCase();
              if (n.indexOf('princess lock') >= 0 || n.indexOf('angel blade') >= 0) {
                var sold = (item.sold||0) + (item.cherrySold||0) + (item.onlineSold||0);
                var missing = item.missing ? (typeof item.missing === 'number' ? item.missing : 1) : 0;
                var broken = item.broken ? (typeof item.broken === 'number' ? item.broken : 1) : 0;
                var target = sold + missing + broken;
                if ((item.qty||1) !== target) {
                  item.qty = target;
                  changed = true;
                }
              }
            });
            if (changed) {
              localStorage.setItem('popup_inv_new_v1', JSON.stringify(inv));
              if (typeof renderWebInventory === 'function') renderWebInventory();
              if (typeof renderInvNew === 'function') renderInvNew();
            }
          }
        }
      } catch(e) {}
    }, 3500);
    // Seed initial vendor to-do items if empty
    setTimeout(function() {
      try {
        var todos = JSON.parse(localStorage.getItem('vendor_todos_v1')) || { vendors: {} };
        if (!todos.vendors) todos.vendors = {};
        // Exclude specific items from web listing
        var invForExclude = JSON.parse(localStorage.getItem('popup_inv_new_v1'));
        if (invForExclude && invForExclude.vendors) {
          var gigiV = invForExclude.vendors.find(function(v) { return (v.name||'').toLowerCase().indexOf('gigi') >= 0; });
          if (gigiV) {
            gigiV.items.forEach(function(item) {
              var n = (item.name||'').toLowerCase();
              if (n.indexOf('top e') >= 0 && !item.webExclude) {
                item.webExclude = true;
                item.webExcludeReason = 'Needs to be fixed first';
              }
              if (n.indexOf('printed bra top') >= 0 && !item.webExclude) {
                item.webExclude = true;
                item.webExcludeReason = 'Not for sale right now';
              }
            });
            localStorage.setItem('popup_inv_new_v1', JSON.stringify(invForExclude));
          }
        }
        // Set Ugly Hot Glass ring descriptions
        var uglyForDesc = invForExclude || JSON.parse(localStorage.getItem('popup_inv_new_v1'));
        if (uglyForDesc && uglyForDesc.vendors) {
          var uglyV2 = uglyForDesc.vendors.find(function(v) { return (v.name||'').toLowerCase().indexOf('ugly') >= 0; });
          if (uglyV2 && !uglyV2._ringDescSet3) {
            var uglyChanged = false;
            uglyV2.items.forEach(function(item) {
              var n = (item.name||'').toLowerCase();
              if (n.indexOf('basic ring') >= 0 || n.indexOf('multicolor ring') >= 0 || n.indexOf('complex ring') >= 0) {
                item.webDescription = '1 of 1 hand blown glass ring';
                item.description = '1 of 1 hand blown glass ring';
                uglyChanged = true;
              }
            });
            uglyV2._ringDescSet3 = true;
            if (uglyChanged) localStorage.setItem('popup_inv_new_v1', JSON.stringify(uglyForDesc));
            localStorage.setItem('popup_inv_new_v1', JSON.stringify(uglyForDesc));
          }
        }
        // Exclude Eventyr Blue Botox Tank from web listing
        var evForWeb = JSON.parse(localStorage.getItem('popup_inv_new_v1'));
        if (evForWeb && evForWeb.vendors) {
          var evV = evForWeb.vendors.find(function(v) { return (v.name||'').toLowerCase().indexOf('eventyr') >= 0; });
          if (evV) {
            evV.items.forEach(function(item) {
              if ((item.name||'').toLowerCase().indexOf('blue botox') >= 0 && !item.webExclude) {
                item.webExclude = true;
                localStorage.setItem('popup_inv_new_v1', JSON.stringify(evForWeb));
              }
            });
          }
        }
        // Set web status to ready for specific vendors
        // Move Ugly Hot Glass Blown Pipe II next to Pipe I
        var uglyForPipe = JSON.parse(localStorage.getItem('popup_inv_new_v1'));
        if (uglyForPipe && uglyForPipe.vendors && !uglyForPipe._pipeMoved) {
          var uglyPV = uglyForPipe.vendors.find(function(v) { return (v.name||'').toLowerCase().indexOf('ugly') >= 0; });
          if (uglyPV) {
            var pipe2Idx = uglyPV.items.findIndex(function(i) { return (i.name||'').indexOf('Glass Blown Pipe II') >= 0; });
            var pipe1Idx = uglyPV.items.findIndex(function(i) { return (i.name||'').indexOf('Glass Blown Pipe I') >= 0 && (i.name||'').indexOf('II') < 0; });
            if (pipe2Idx >= 0 && pipe1Idx >= 0 && Math.abs(pipe2Idx - pipe1Idx) > 1) {
              var pipe2 = uglyPV.items.splice(pipe2Idx, 1)[0];
              var newPipe1Idx = uglyPV.items.findIndex(function(i) { return (i.name||'').indexOf('Glass Blown Pipe I') >= 0 && (i.name||'').indexOf('II') < 0; });
              uglyPV.items.splice(newPipe1Idx + 1, 0, pipe2);
              uglyForPipe._pipeMoved = true;
              localStorage.setItem('popup_inv_new_v1', JSON.stringify(uglyForPipe));
            }
          }
        }
        // Set web status for specific vendors — only runs once per version
        var invForWeb = JSON.parse(localStorage.getItem('popup_inv_new_v1'));
        // Split Eventyr bikini — delayed to run after Supabase pull
        setTimeout(function() {
          try {
            var invBikini = JSON.parse(localStorage.getItem('popup_inv_new_v1'));
            if (!invBikini || !invBikini.vendors) return;
            var evSplit = invBikini.vendors.find(function(v) { return (v.name||'').toLowerCase().indexOf('eventyr') >= 0; });
            if (!evSplit || evSplit._bikiniSplit) return;
            var bikiniIdx = evSplit.items.findIndex(function(i) { var n = (i.name||'').toLowerCase(); return n.indexOf('ruffled unicorn bikini') >= 0 && n.indexOf('hot pink') < 0 && n.indexOf('light pink') < 0; });
            if (bikiniIdx < 0) return;
            var orig = evSplit.items[bikiniIdx];
            var hotPink = JSON.parse(JSON.stringify(orig));
            hotPink.id = 'inv_ev_hotpink_' + Date.now();
            hotPink.name = 'Ruffled Unicorn Bikini - Hot Pink';
            hotPink.sizes = [];
            hotPink.qty = 1;
            hotPink.sold = 1;
            hotPink.webSizeDetails = 'XS/S';
            var lightPink = JSON.parse(JSON.stringify(orig));
            lightPink.id = 'inv_ev_lightpink_' + Date.now();
            lightPink.name = 'Ruffled Unicorn Bikini - Light Pink Glitter';
            lightPink.sizes = [];
            lightPink.qty = 1;
            lightPink.sold = 0;
            lightPink.webSizeDetails = 'S/M';
            evSplit.items.splice(bikiniIdx, 1, hotPink, lightPink);
            evSplit._bikiniSplit = true;
            localStorage.setItem('popup_inv_new_v1', JSON.stringify(invBikini));
            console.log('[data] Split Ruffled Unicorn Bikini into Hot Pink + Light Pink Glitter');
            if (typeof renderWebInventory === 'function') renderWebInventory();
          } catch(e) { console.error('[data] Bikini split error:', e); }
        }, 5000);
        // Twinker Fairy: no longer have inventory, not listing
        var invForTwinker = JSON.parse(localStorage.getItem('popup_inv_new_v1'));
        if (invForTwinker && invForTwinker.vendors) {
          var twinkerV = invForTwinker.vendors.find(function(v) { return (v.name||'').toLowerCase().indexOf('twinker') >= 0; });
          if (twinkerV && twinkerV.returnPlan === 'keeping') {
            twinkerV.returnPlan = 'shipping-back';
            localStorage.setItem('popup_inv_new_v1', JSON.stringify(invForTwinker));
          }
        }
        // Ugly Hot: mark all items as images taken
        if (invForWeb && invForWeb.vendors && !invForWeb._uglyImgTaken) {
          var uglyWeb = invForWeb.vendors.find(function(v) { return (v.name||'').toLowerCase().indexOf('ugly') >= 0; });
          if (uglyWeb) {
            uglyWeb.items.forEach(function(item) {
              if (!item.webImageStatus || item.webImageStatus === 'none') item.webImageStatus = 'taken';
            });
            invForWeb._uglyImgTaken = true;
            localStorage.setItem('popup_inv_new_v1', JSON.stringify(invForWeb));
          }
        }
        if (invForWeb && invForWeb.vendors && !invForWeb._webReady4) {
          invForWeb.vendors.forEach(function(v) {
            var vn = (v.name||'').toLowerCase();
            // Dalmatina: all items LIVE
            if (vn.indexOf('dalmatina') >= 0) {
              v.items.forEach(function(item) { item.webStatus = 'live'; });
            }
            // Amelia: all items ready
            if (vn.indexOf('amelia') >= 0) {
              v.items.forEach(function(item) { if (!item.webStatus || item.webStatus === 'not-ready') item.webStatus = 'ready'; });
            }
          });
          invForWeb._webReady4 = true;
          localStorage.setItem('popup_inv_new_v1', JSON.stringify(invForWeb));
        }
        if (todos._seedV >= 4) return;
        var seed = {
          'Amelia Briggs': [
            'Need dimensions for each bag',
            'Need pictures of each bag'
          ],
          'Ceramicism': [
            'Bio',
            'Description and dimensions for Shrine II',
            'Images of both remaining pieces'
          ],
          'Dev Rooney': [
            'Ask about prices for feather clips — now $125-135 on her website'
          ],
          'Eva Conrad': [
            'Bio'
          ],
          'Deposit Unknown': [
            'Dimensions for each item',
            'Double check all items are food, microwave, and dishwasher safe',
            'Photograph all her work'
          ],
          'DALMATINA': [
            'Simplify care instructions',
            'Bio'
          ],
          'Created by Nora': [
            'Descriptions of each item',
            'Sizing for each item',
            'Bio'
          ]
        };
        var changed = false;
        Object.keys(seed).forEach(function(vendorName) {
          if (!todos.vendors[vendorName]) todos.vendors[vendorName] = [];
          var existing = todos.vendors[vendorName].map(function(t) { return t.text; });
          seed[vendorName].forEach(function(text) {
            if (existing.indexOf(text) < 0) {
              todos.vendors[vendorName].push({ text: text, done: false, added: '2026-10-06' });
              changed = true;
            }
          });
        });
        todos._seedV = 4;
        localStorage.setItem('vendor_todos_v1', JSON.stringify(todos));
      } catch(e) {}
    }, 3500);
    // Seed payment history from sales reports — runs until all vendors have correct data
    setTimeout(function() {
      try {
        var inv = JSON.parse(localStorage.getItem('popup_inv_new_v1'));
        if (!inv || !inv.vendors) return;
        var payouts = {
          'aric': 385, 'ceramicism': 1035, 'dalmatina': 1596,
          'conner': 280, 'deposit unknown': 355, 'dev': 1728, 'eerie': 1832,
          'emily': 1015, 'eventyr': 2434, 'gigi': 1466.50,
          'harlot': 2629, 'isa /': 56, 'sucre': 56, 'ivey': 669,
          'madeline': 1680,
          'konsensuss': 529, 'leonie': 937, 'medea': 753,
          'minena': 2366, 'nora': 992, 'ogbff': 952, 'orchard': 402,
          'oscr': 392, 'ossinger': 106, 'pote': 385, 'sagitta': 322,
          'salteye': 599, 'sticky': 1414, 'svetlana': 1531,
          'taotao': 2056, 'taottao': 2056, 'tori': 420, 'twinker': 355, 'ugly': 714, 'veda': 287, 'zoe': 180,
          'chunky': 39
        };
        var noPay = [];
        var changed = false;
        inv.vendors.forEach(function(v) {
          var name = (v.name || '').toLowerCase();
          // Skip Taotao only
          if (noPay.some(function(n) { return name.indexOf(n) >= 0; })) {
            if (v.paymentStatus !== 'not-paid') {
              v.paymentStatus = 'not-paid'; changed = true;
            }
            return;
          }
          // Find matching payout amount
          var match = Object.keys(payouts).find(function(k) { return name.indexOf(k) >= 0; });
          if (!match) return;
          var amt = payouts[match];
          // Seed payment history if missing or wrong amount
          var hasCorrectPayment = v.paymentHistory && v.paymentHistory.length && v.paymentHistory.some(function(p) { return p.amount === amt; });
          if (!hasCorrectPayment) {
            v.paymentHistory = [{ date: '2026-09-01', amount: amt, items: '46 Hester store sales' }];
            v.previouslyPaid = amt;
            changed = true;
          }
          // Mark as sent if not already received
          if (v.paymentStatus !== 'received' && v.paymentStatus !== 'sent') {
            v.paymentStatus = 'sent';
            changed = true;
          }
          // Set lastSettled from payment history date
          if (!v.lastSettled && v.paymentHistory && v.paymentHistory.length) {
            var latestDate = '';
            v.paymentHistory.forEach(function(p) { if (p.date && p.date > latestDate) latestDate = p.date; });
            if (latestDate) { v.lastSettled = latestDate; changed = true; }
          }
          // Ugly Hot: fix to exactly 3 payments, deduplicate
          if (name.indexOf('ugly') >= 0) {
            v.paymentHistory = [
              { date: '2026-09-01', amount: 714, items: '46 Hester store sales' },
              { date: '2026-09-25', amount: 133, items: '4 online rings (Del paid)' },
              { date: '2026-09-30', amount: 28, items: 'Cherry Bomb basic ring' }
            ];
            v.previouslyPaid = 875;
            v.paymentStatus = 'received';
            v.lastSettled = '2026-09-30';
          }
          // Veda Sun: fix to exactly 2 payments, deduplicate
          if (name.indexOf('veda') >= 0) {
            v.paymentHistory = [
              { date: '2026-09-01', amount: 287, items: '46 Hester store sales' },
              { date: '2026-09-30', amount: 28, items: 'Cherry Bomb cup' }
            ];
            v.previouslyPaid = 315;
            v.paymentStatus = 'received';
            v.lastSettled = '2026-09-30';
          }
          // Eventyr: fix Corset II sold:6→5 and Botox tank sold:5→4
          if (name.indexOf('eventyr') >= 0) {
            v.items.forEach(function(item) {
              var n = (item.name||'').toLowerCase();
              if (n.indexOf('corset ii') >= 0 && (item.sold||0) > 5) { item.sold = 5; changed = true; }
              if (n.indexOf('botox tank') >= 0 && n.indexOf('blue') < 0 && (item.sold||0) > 4) { item.sold = 4; changed = true; }
            });
            // Paid $2,434 (settled period) + $25 (new necklace) = $2,459
            v.paymentHistory = [
              { date: '2026-09-01', amount: 2434, items: '46 Hester store sales (30 items)' },
              { date: '2026-09-15', amount: 25, items: 'Juvederm necklace (period 2)' }
            ];
            v.previouslyPaid = 2459;
            changed = true;
          }
          // Tori: paid $420 total. $60 price correction owed to designer (we undercharged).
          // Shipping is our internal cost, not part of their net.
          if (name.indexOf('tori') >= 0 && name.indexOf('tori tea') >= 0) {
            v.paymentHistory = [
              { date: '2026-09-01', amount: 420, items: 'All sales (store + cherry) + $60 price correction' }
            ];
            v.previouslyPaid = 420;
            v.extraPayments = [
              { id: 'ext_price', amount: 60, description: 'Price correction ($30 vs $35 per tin)', designerOwed: true },
              { id: 'ext_ship', amount: 22.9, description: 'Shipping of extra stock back to them' }
            ];
            changed = true;
          }
          // Emily: $108 Chrome Star already in $1,015 payment
          if (name.indexOf('emily') >= 0) {
            v.paymentHistory = [
              { date: '2026-09-01', amount: 1015, items: '46 Hester store sales (incl. $108 broken Chrome Star)' }
            ];
            v.previouslyPaid = 1015;
            // Chrome Star was broken, we paid her full price — mark as designerOwed
            v.extraPayments = [
              { id: 'ext_chrome', amount: 108, description: 'Broken Chrome Star (full price owed)', designerOwed: true }
            ];
            changed = true;
          }
          // Madeline: Del paid mirror directly ($1,260), chair through us ($1,680)
          if (name.indexOf('madeline') >= 0) {
            v.paymentHistory = [
              { date: '2026-09-01', amount: 1680, items: 'Chair sale (70% commission)' },
              { date: '2026-09-01', amount: 1260, items: 'Mirror — Del paid directly (noCommission purchase)' }
            ];
            v.previouslyPaid = 2940;
            changed = true;
          }
          // Nora: fix payments, keep rush fee (paid to her), clear price corrections (in updated prices)
          if (name.indexOf('nora') >= 0) {
            v.paymentHistory = [
              { date: '2026-09-01', amount: 992, items: '46 Hester store sales (incl. $30 rush fee)' },
              { date: '2026-09-15', amount: 24, items: 'Updated price corrections balance' }
            ];
            v.previouslyPaid = 1016;
            // Keep only the rush fee — price corrections already in updated item prices
            v.extraPayments = [{ id: 'ext_rush', amount: 30, description: 'Rush Fee For Dress', designerOwed: true }];
            changed = true;
          }
        });
        // Fix: Sticky Glass Bubble Glass III was NOT sold — clear sold count
        var stickyV = inv.vendors.find(function(v) { return (v.name||'').toLowerCase().indexOf('sticky') >= 0; });
        if (stickyV) {
          stickyV.items.forEach(function(item) {
            if ((item.name||'').toLowerCase().indexOf('bubble') >= 0 && (item.name||'').toLowerCase().indexOf('iii') >= 0 && (item.sold||0) > 0) {
              item.sold = 0;
              changed = true;
            }
          });
        }
        // Mark fully settled vendors
        // Harlot: fix Pearl Necklace (shoot) and add missing 1/1 Pearls
        var harlotFix = inv.vendors.find(function(v) { return (v.name||'').toLowerCase().indexOf('harlot') >= 0; });
        if (harlotFix && !harlotFix._pearlFix) {
          harlotFix.items.forEach(function(item) {
            // Pearl (shoot): price $300→$290, sold 2→1, remove noComm
            if ((item.name||'').indexOf('shoot') >= 0) {
              item.salePrice = 290; item.sold = 1; item.noCommission = 0;
            }
          });
          // Add 1/1 Necklace (Pearls) — 2 sold at $300 each
          var hasPearl1of1 = harlotFix.items.some(function(i) { return (i.name||'').indexOf('1/1 Necklace (Pearls)') >= 0; });
          if (!hasPearl1of1) {
            harlotFix.items.push({
              id: 'inv_harlot_pearl1of1', name: '1/1 Necklace (Pearls)', salePrice: 300, qty: 2, sold: 2,
              category: 'jewelry', photo: '', description: '', material: '', care: '', notes: ''
            });
          }
          harlotFix._pearlFix = true;
          changed = true;
        }
        // Harlot: add second payment for cherry/online items
        var harlotV = inv.vendors.find(function(v) { return (v.name||'').toLowerCase().indexOf('harlot') >= 0; });
        if (harlotV) {
          var hasHarlotPay2 = harlotV.paymentHistory && harlotV.paymentHistory.some(function(p) { return p.items && p.items.indexOf('cherry') >= 0; });
          if (!hasHarlotPay2) {
            if (!harlotV.paymentHistory) harlotV.paymentHistory = [];
            harlotV.paymentHistory.push({ date: '2026-09-30', amount: 510.99, items: 'Tall Tale (online), Sword White (cherry), Sword Olive (online)' });
            harlotV.previouslyPaid = 0;
            harlotV.paymentHistory.forEach(function(p) { harlotV.previouslyPaid += (p.amount || 0); });
            changed = true;
          }
        }
        var settledNames = ['dev', 'eerie', 'eventyr', 'conner', 'svetlana', 'sticky', 'ossinger', 'orchard', 'madeline', 'konsensuss', 'harlot', 'tori', 'nora', 'emily', 'taotao', 'taottao', 'tattao'];
        inv.vendors.forEach(function(v) {
          var name = (v.name || '').toLowerCase();
          if (settledNames.some(function(s) { return name.indexOf(s) >= 0; })) {
            if (v.paymentStatus !== 'received') {
              v.paymentStatus = 'received';
              if (!v.lastSettled) v.lastSettled = '2026-09-30';
              changed = true;
            }
          }
        });
        // Fix: Orchard Lace Pant qty:4, sold:3 (3 sold, 1 remaining)
        var orchardV = inv.vendors.find(function(v) { return (v.name||'').toLowerCase().indexOf('orchard') >= 0; });
        if (orchardV) {
          orchardV.items.forEach(function(item) {
            if ((item.name||'').toLowerCase().indexOf('lace pant') >= 0) {
              if ((item.qty||1) !== 4) { item.qty = 4; changed = true; }
              if ((item.sold||0) !== 3) { item.sold = 3; changed = true; }
              if (item.webExclude) { delete item.webExclude; changed = true; }
            }
          });
        }
        // Fix: Dev Spiral earring (blue) sold:2→1
        var devV = inv.vendors.find(function(v) { return (v.name||'').toLowerCase().indexOf('dev ') >= 0; });
        if (devV) {
          devV.items.forEach(function(item) {
            if ((item.name||'').toLowerCase() === 'spiral earring (blue)' && (item.sold||0) > 1) {
              item.sold = 1; changed = true;
            }
          });
        }
        // Fix: Deposit Unknown Grid Orange Mug qty should be 2
        var depUnk = inv.vendors.find(function(v) { return v.name && v.name.toLowerCase().indexOf('deposit') >= 0; });
        if (depUnk) {
          depUnk.items.forEach(function(item) {
            if ((item.name || '').toLowerCase().indexOf('grid orange') >= 0 && (item.qty || 1) === 1) {
              item.qty = 2;
              changed = true;
            }
          });
        }
        // Fix: Svetlana Mug set I and VI have extra sold marks (should be 1 each, not 2)
        // Also add second payment ($81.50 for online mug, overpaid by $15)
        var svetV = inv.vendors.find(function(v) { return (v.name||'').toLowerCase().indexOf('svetlana') >= 0; });
        if (svetV) {
          svetV.items.forEach(function(item) {
            var n = (item.name||'').toLowerCase();
            if (n === 'mug + saucer set i' && (item.sold||0) > 1) { item.sold = 1; changed = true; }
            if (n === 'mug + saucer set vi' && (item.sold||0) > 1) { item.sold = 1; changed = true; }
            // Single Mug VIII was not sold — IX was. Fix swap.
            if (n === 'single mug viii' && (item.sold||0) > 0) { item.sold = 0; changed = true; }
            if (n === 'single mug ix' && (item.sold||0) === 0) { item.sold = 1; changed = true; }
          });
          var hasSvetPay2 = svetV.paymentHistory && svetV.paymentHistory.some(function(p) { return p.amount === 81.5; });
          if (!hasSvetPay2) {
            if (!svetV.paymentHistory) svetV.paymentHistory = [];
            svetV.paymentHistory.push({ date: '2026-09-15', amount: 81.5, items: 'Online mug+saucer III (overpaid $15 — should have been $66.50)' });
            svetV.previouslyPaid = 0;
            svetV.paymentHistory.forEach(function(p) { svetV.previouslyPaid += (p.amount || 0); });
            changed = true;
          }
        }
        // Fix: Dalmatina — tank paid out, fully settled
        var dalm = inv.vendors.find(function(v) { return v.name && v.name.toLowerCase().indexOf('dalmatina') >= 0; });
        if (dalm) {
          dalm.items.forEach(function(item) {
            if ((item.name || '').toLowerCase().indexOf('cobalt') >= 0 && (item.onlineSold || 0) > 0 && !item.noCommission) {
              item.noCommission = 1;
              changed = true;
            }
          });
          // Add tank payout and mark fully settled
          var hasTankPay = dalm.paymentHistory && dalm.paymentHistory.some(function(p) { return p.items && p.items.indexOf('tank') >= 0; });
          if (!hasTankPay) {
            if (!dalm.paymentHistory) dalm.paymentHistory = [];
            dalm.paymentHistory.push({ date: '2026-09-15', amount: 126, items: 'Online tank (bought at 70%)' });
            dalm.previouslyPaid = 0;
            dalm.paymentHistory.forEach(function(p) { dalm.previouslyPaid += (p.amount || 0); });
            changed = true;
          }
          dalm.paymentStatus = 'received';
          dalm.lastSettled = '2026-09-30';
        }
        if (changed) {
          localStorage.setItem('popup_inv_new_v1', JSON.stringify(inv));
          console.log('[data] Seeded payment history from sales reports');
        }
      } catch(e) {}
    }, 3500);
    // Mark legacy fixes as done so they never run again
    setTimeout(function() { localStorage.setItem('_legacyFixesDone_v2', '1'); }, 6000);
    } else {
      console.log('[data] Legacy fixes already applied, skipping');
    }
  });
})();
