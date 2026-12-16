use lifeboat_types::{LifeboatError, RollingSpendTracker, ALLOWANCE_BUCKETS};
use soroban_sdk::{Env, Vec};

pub fn empty_tracker(env: &Env, bucket_secs: u64, now: u64) -> RollingSpendTracker {
    let mut buckets = Vec::new(env);
    for _ in 0..ALLOWANCE_BUCKETS {
        buckets.push_back(0);
    }
    RollingSpendTracker {
        head_bucket: now / bucket_secs,
        buckets,
    }
}

pub fn sync_tracker(
    env: &Env,
    tracker: &RollingSpendTracker,
    bucket_secs: u64,
    now: u64,
) -> RollingSpendTracker {
    let current_bucket = now / bucket_secs;
    if current_bucket <= tracker.head_bucket {
        return tracker.clone();
    }

    let diff = current_bucket - tracker.head_bucket;
    if diff >= ALLOWANCE_BUCKETS as u64 {
        return empty_tracker(env, bucket_secs, now);
    }

    let mut next_buckets = tracker.buckets.clone();
    let mut step = 1u64;
    while step <= diff {
        let b = tracker.head_bucket + step;
        let slot = (b % (ALLOWANCE_BUCKETS as u64)) as u32;
        next_buckets.set(slot, 0);
        step += 1;
    }

    RollingSpendTracker {
        head_bucket: current_bucket,
        buckets: next_buckets,
    }
}

pub fn rolling_spent(tracker: &RollingSpendTracker) -> Result<i128, LifeboatError> {
    let mut total: i128 = 0;
    for amt in tracker.buckets.iter() {
        total = total.checked_add(amt).ok_or(LifeboatError::MathOverflow)?;
    }
    Ok(total)
}

pub fn record_spend(
    env: &Env,
    tracker: &RollingSpendTracker,
    bucket_secs: u64,
    now: u64,
    amount: i128,
) -> Result<RollingSpendTracker, LifeboatError> {
    if amount < 0 {
        return Err(LifeboatError::InvalidConfig);
    }
    let mut synced = sync_tracker(env, tracker, bucket_secs, now);
    let slot = (synced.head_bucket % (ALLOWANCE_BUCKETS as u64)) as u32;
    let cur = synced.buckets.get(slot).unwrap_or(0);
    let next_val = cur.checked_add(amount).ok_or(LifeboatError::MathOverflow)?;
    synced.buckets.set(slot, next_val);
    Ok(synced)
}
