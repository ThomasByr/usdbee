use crate::values::XformQuery;
use openusd::gf;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

/// Owner-thread cache keyed by (prim path, queried time), evicted oldest
/// first, under a byte budget and an entry ceiling. Both users are fed in
/// authored-time order by playback, where insertion order is as good as
/// least-recently-used and costs nothing per hit, so a hit does not refresh
/// an entry's position: re-insertion on write already does.
///
/// The time bits bucket first (`Option<f64>` is not `Hash`, and NaN keys
/// would be ambiguous), so a hit resolves the path through `&str` and the
/// memo's hot read (`node_transform`) allocates nothing.
pub(crate) struct KeyedCache<V> {
    // Each entry carries its own charge, so a refresh can credit the old one.
    time_buckets: HashMap<Option<u64>, TimeBucket<V>>,
    order: VecDeque<(Arc<str>, Option<u64>)>,
    bytes: usize,
    len: usize,
    byte_budget: usize,
    entry_ceiling: usize,
}

type TimeBucket<V> = HashMap<Arc<str>, (V, usize)>;

impl<V> KeyedCache<V> {
    fn with_limits(byte_budget: usize, entry_ceiling: usize) -> Self {
        Self {
            time_buckets: HashMap::new(),
            order: VecDeque::new(),
            bytes: 0,
            len: 0,
            byte_budget,
            entry_ceiling,
        }
    }

    pub(crate) fn get(&self, path: &str, time: Option<f64>) -> Option<&V> {
        self.time_buckets
            .get(&time.map(f64::to_bits))?
            .get(path)
            .map(|(value, _)| value)
    }

    /// Size the asked-time bucket and the order queue for one walk's node
    /// count, so its first inserts do not grow both maps repeatedly.
    pub(crate) fn reserve(&mut self, time: Option<f64>, entries: usize) {
        self.time_buckets.reserve(1);
        self.time_buckets
            .entry(time.map(f64::to_bits))
            .or_default()
            .reserve(entries);
        self.order.reserve(entries);
    }

    /// Insert (or refresh) one entry charged `bytes`, then evict the oldest
    /// entries until both limits hold again. An entry charged more than the
    /// whole budget is refused: keeping it would park it outside the
    /// accounting, where one pathological entry could hold unbounded memory.
    /// The caller still serves what it just built, it just is not cached.
    pub(crate) fn insert(&mut self, path: Arc<str>, time: Option<f64>, value: V, bytes: usize) {
        if bytes > self.byte_budget {
            return;
        }
        let bits = time.map(f64::to_bits);
        if let Some((_, previous)) = self
            .time_buckets
            .entry(bits)
            .or_default()
            .insert(path.clone(), (value, bytes))
        {
            // A refresh keeps its place in the queue.
            self.bytes = self.bytes - previous + bytes;
        } else {
            self.order.push_back((path, bits));
            self.bytes += bytes;
            self.len += 1;
        }
        while self.len > 1 && (self.bytes > self.byte_budget || self.len > self.entry_ceiling) {
            let Some((path, bits)) = self.order.pop_front() else {
                break;
            };
            let Some(bucket) = self.time_buckets.get_mut(&bits) else {
                continue;
            };
            if let Some((_, freed)) = bucket.remove(&path) {
                self.bytes -= freed;
                self.len -= 1;
            }
            if bucket.is_empty() {
                self.time_buckets.remove(&bits);
            }
        }
    }

    pub(crate) fn clear(&mut self) {
        self.time_buckets.clear();
        self.order.clear();
        self.bytes = 0;
        self.len = 0;
    }

    fn len(&self) -> usize {
        self.len
    }

    fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Free space before the next insert would evict. The oldest entry is the
    /// one playback reaches next, so a warner checks this instead of churning.
    fn headroom(&self) -> usize {
        self.byte_budget.saturating_sub(self.bytes)
    }

    fn has_entry_room(&self) -> bool {
        self.len < self.entry_ceiling
    }
}

/// Tessellation cache owned by the stage-owner thread: (prim path, time as
/// queried) -> the prim's packed geometry. `None` and `Some(t)` are distinct
/// keys. The packed form is cached rather than the mesh: every reader wants
/// those bytes, and re-packing a hit (a byte-wise per-vertex loop in
/// unoptimized builds, 6.3 ms per 14-prim batch in dev) was pure waste. The
/// charge is the packed length, and a mesh packed larger than the whole
/// budget is not cached at all (`KeyedCache::insert` refuses it), so one
/// pathological prim cannot sit outside the accounting.
pub struct MeshCache {
    entries: KeyedCache<Arc<[u8]>>,
    // Shared with StageState so tessellation-filling work can be counted
    // from outside the owner thread.
    tessellations: Arc<AtomicUsize>,
}

impl Default for MeshCache {
    fn default() -> Self {
        Self::new()
    }
}

impl MeshCache {
    // The budget must hold a full animation loop, or playback thrashes: the
    // CarbonFrameBike authors 281 time codes for 14 deforming prims (3,934
    // entries, 150.7 MiB of MeshData measured, capacities included), and a
    // mid-loop clear made every step re-tessellate all 14 (54 ms/step in dev,
    // 4.6 ms in release). The charge is the packed byte length, not
    // `MeshData::size_bytes`: no Vec capacity rides along, so these entries
    // cost no more than that measurement. 256 MiB fits the loop with headroom;
    // the entry ceiling bounds a scene of many tiny meshes (8,192 holds the
    // loop's 3,934 entries and Kitchen_set_instanced's 1,462 prototype
    // meshes).
    const BYTE_BUDGET: usize = 256 * 1024 * 1024;
    const ENTRY_CEILING: usize = 8192;

    pub fn new() -> Self {
        Self::with_counter(Arc::new(AtomicUsize::new(0)))
    }

    pub fn with_counter(counter: Arc<AtomicUsize>) -> Self {
        Self {
            entries: KeyedCache::with_limits(Self::BYTE_BUDGET, Self::ENTRY_CEILING),
            tessellations: counter,
        }
    }

    /// The eviction and warmup-budget pins drive the limits with these.
    #[cfg(test)]
    pub(crate) fn with_limits(byte_budget: usize, entry_ceiling: usize) -> Self {
        Self {
            entries: KeyedCache::with_limits(byte_budget, entry_ceiling),
            tessellations: Arc::new(AtomicUsize::new(0)),
        }
    }

    /// Whether one more entry charged `bytes` fits without evicting.
    pub(crate) fn fits(&self, bytes: usize) -> bool {
        self.entries.has_entry_room() && bytes <= self.entries.headroom()
    }

    pub fn get(&self, path: &str, time: Option<f64>) -> Option<Arc<[u8]>> {
        self.entries.get(path, time).cloned()
    }

    pub fn insert(&mut self, path: String, time: Option<f64>, packed: Arc<[u8]>) {
        self.tessellations.fetch_add(1, Ordering::Relaxed);
        let bytes = packed.len();
        self.entries.insert(Arc::from(path), time, packed, bytes);
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Bytes charged to the cache, so a warm step can price the next one.
    pub(crate) fn charge(&self) -> usize {
        self.entries.bytes
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// Owner-thread cache of fully assembled pose frames keyed by their exact
/// queried time (`None` or the f64 bits; exact keys are as safe here as in
/// the MeshCache because playback asks for authored time codes). Without
/// this cache a warm pose would re-walk the 190-node delta tree, re-pack the
/// deforming mesh and copy the frame twice, all from data the other caches
/// already held (2.9 ms/pose in dev); the response bytes are a pure function of
/// (stage, time) for as long as those caches stand, so the whole frame is
/// what gets cached. A hit is a map lookup and the one copy the reply needs.
pub struct PoseFrameCache {
    entries: KeyedCache<Arc<[u8]>>,
    // Shared with StageState so a hit can be counted from outside the owner
    // thread (the timing-independent proof the dedup pins use).
    hits: Arc<AtomicUsize>,
}

impl Default for PoseFrameCache {
    fn default() -> Self {
        Self::new()
    }
}

impl PoseFrameCache {
    // Measured on the bike (190 delta nodes, one deforming prim): a frame is
    // ~15 KiB of node table + path and material tables plus ~24 KiB of
    // geometry, call it 45 KiB. 64 MiB holds ~1,450 frames, i.e. five full
    // passes over the clip's 281 authored codes, so a loop replayed twice
    // never re-assembles a frame it already has. The entry ceiling bounds a
    // scene of many tiny frames; the byte budget binds first on real ones.
    const BYTE_BUDGET: usize = 64 * 1024 * 1024;
    const ENTRY_CEILING: usize = 4096;

    pub fn new() -> Self {
        Self::with_counter(Arc::new(AtomicUsize::new(0)))
    }

    pub fn with_counter(hits: Arc<AtomicUsize>) -> Self {
        Self {
            entries: KeyedCache::with_limits(Self::BYTE_BUDGET, Self::ENTRY_CEILING),
            hits,
        }
    }

    /// The counter-free constructor the eviction pins drive with tiny limits.
    #[cfg(test)]
    pub(crate) fn with_limits(byte_budget: usize, entry_ceiling: usize) -> Self {
        Self {
            entries: KeyedCache::with_limits(byte_budget, entry_ceiling),
            hits: Arc::new(AtomicUsize::new(0)),
        }
    }

    pub(crate) fn get(&mut self, time: Option<f64>) -> Option<Arc<[u8]>> {
        match self.entries.get(POSE_FRAME_PATH, time).cloned() {
            Some(frame) => {
                self.hits.fetch_add(1, Ordering::Relaxed);
                Some(frame)
            }
            None => None,
        }
    }

    pub(crate) fn insert(&mut self, time: Option<f64>, frame: Arc<[u8]>) {
        let bytes = frame.len();
        self.entries
            .insert(Arc::from(POSE_FRAME_PATH), time, frame, bytes);
    }

    /// Whether one more frame charged `bytes` fits without evicting.
    pub(crate) fn fits(&self, bytes: usize) -> bool {
        self.entries.has_entry_room() && bytes <= self.entries.headroom()
    }

    /// Bytes charged to the cache, so a warm step can price the next one.
    pub(crate) fn charge(&self) -> usize {
        self.entries.bytes
    }

    pub(crate) fn clear(&mut self) {
        self.entries.clear();
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }
}

/// Pose frames are keyed by time alone; the path half of the keyed cache
/// stays empty. One stage per owner thread, so no path discriminator is
/// needed.
pub(crate) const POSE_FRAME_PATH: &str = "";

/// Owner-thread memo of sampled local matrices: (prim path, queried time) ->
/// matrix. The skeleton hoists every prim whose xformOps author no samples
/// (`SkeletonFacts::static_transform`); this covers the animated half, which
/// would otherwise re-compose `xformOpOrder` and every op on each walk step
/// (174 of the bike's 190 delta nodes, 112 ms/step in dev, 2.4 ms in
/// release). Same lifecycle as the MeshCache: cleared on `Open` and by every
/// mutation — `warm_xform_keep` included, since a default-time xform write
/// is exactly what can falsify an entry.
pub(crate) type TransformMemo = KeyedCache<gf::Mat4d>;

pub(crate) fn new_transform_memo() -> TransformMemo {
    // A bike loop is 174 animated prims x 281 codes = 48,894 entries, ~10 MiB
    // with keys; 64 MiB / 131,072 entries holds several such loops of
    // authored codes without ever clearing, and eviction only costs a
    // recomputed matrix.
    KeyedCache::with_limits(64 * 1024 * 1024, 131_072)
}

/// Per-prim cached xform composition queries, keyed by prim path. Cleared on
/// `Open` and every committed edit: the queries re-resolve their values when
/// the prim's revision moves, but each stack's per-op declaration checks are
/// built once, so a declared-type change without an order change needs it.
pub(crate) type XformQueries = HashMap<Arc<str>, XformQuery>;

pub(crate) fn new_xform_queries() -> XformQueries {
    XformQueries::new()
}

#[cfg(test)]
mod keyed_cache_tests {
    use super::KeyedCache;

    fn key(name: &str) -> std::sync::Arc<str> {
        name.into()
    }

    // Synthetic per-entry charges: the byte budget, not the entry ceiling,
    // must drive eviction, and an entry charged more than the whole budget is
    // refused rather than kept uncharged.
    #[test]
    fn byte_budget_evicts_oldest_and_refuses_an_oversized_entry() {
        let mut cache = KeyedCache::with_limits(1000, 100);
        for name in ["a", "b", "c"] {
            cache.insert(key(name), None, name.to_string(), 400);
        }
        assert!(cache.get("a", None).is_none(), "oldest evicted by bytes");
        assert_eq!(cache.len(), 2, "far below the 100-entry ceiling");
        assert_eq!(cache.bytes, 800);
        // Eviction trimmed the oldest entries only, never cleared the cache.
        assert_eq!(cache.get("b", None), Some(&"b".to_string()));
        assert_eq!(cache.get("c", None), Some(&"c".to_string()));

        cache.insert(key("huge"), None, "huge".to_string(), 4096);
        assert!(cache.get("huge", None).is_none(), "oversized is refused");
        assert_eq!(cache.len(), 2, "the fitting entries stayed");
        assert_eq!(cache.bytes, 800);

        cache.clear();
        assert_eq!(cache.bytes, 0);
        assert!(cache.is_empty());
    }
}

#[cfg(test)]
mod pose_frame_cache_tests {
    use super::PoseFrameCache;
    use std::sync::Arc;

    fn frame(byte: u8) -> Arc<[u8]> {
        Arc::from(vec![byte; 4])
    }

    // The frame cache is byte-bounded like the MeshCache: over budget it
    // evicts the oldest assembled frame, and a hit returns the same bytes.
    #[test]
    fn byte_budget_evicts_the_oldest_frame_and_a_hit_returns_it() {
        let mut cache = PoseFrameCache::with_limits(12, 8);
        cache.insert(Some(1.0), frame(1));
        cache.insert(Some(2.0), frame(2));
        cache.insert(Some(3.0), frame(3));
        assert_eq!(cache.len(), 3, "three 4-byte frames fit 12 bytes");
        assert_eq!(cache.get(Some(2.0)).as_deref(), Some(&[2u8; 4][..]));

        cache.insert(Some(4.0), frame(4));
        assert_eq!(cache.len(), 3, "the newest frame made room for itself");
        assert!(
            cache.get(Some(1.0)).is_none(),
            "the oldest frame went first"
        );
        assert!(cache.get(Some(4.0)).is_some());

        cache.clear();
        assert_eq!(cache.len(), 0);
        assert!(cache.get(Some(4.0)).is_none());
    }

    // An entry charged more than the whole budget is never cached: keeping it
    // would hold it outside the accounting, so one pathological frame could
    // use unbounded memory. The request is still served, just not cached.
    #[test]
    fn an_entry_over_the_whole_budget_is_refused() {
        let mut cache = PoseFrameCache::with_limits(8, 8);
        cache.insert(Some(1.0), frame(1));
        cache.insert(Some(2.0), Arc::from(vec![2u8; 9]));
        assert_eq!(cache.len(), 1, "the oversized frame was refused");
        assert!(
            cache.get(Some(2.0)).is_none(),
            "the oversized frame is not cached"
        );
        assert!(cache.get(Some(1.0)).is_some(), "the fitting frame survived");
    }
}
