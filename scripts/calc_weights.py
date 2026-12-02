#!/usr/bin/env python3
"""
Weibo Follow Law (v1.6.0) - Feature Screening, Dual-Source Weight Calibration, and RYG Scoring Reference Script.

Zero external dependencies (Python 3 standard library only).
Privacy note: All inputs and outputs should use anonymized sample IDs. Built-in --demo mode uses
100% synthetic placeholder identifiers.

Input JSON schema (--input):
{
  "targets": [
    { "id": "demo_target_1", "friends_count": 420, "following": ["demo_kol_a", "demo_kol_b"] }
  ],
  "baselines": [
    { "id": "demo_baseline_1", "friends_count": 310, "following": ["demo_utility_bot"] }
  ],
  "accounts_meta": {
    "demo_kol_a": { "name": "demo_kol_a", "category": "hard_politics", "followers_count": 650000 },
    "demo_utility_bot": { "name": "demo_utility_bot", "category": "utility", "followers_count": 15000000 }
  }
}
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Set

VALID_CATEGORIES = (
    "hard_politics",
    "geopolitics",
    "military",
    "macro_tech_econ",
    "law_civic",
    "history_culture",
    "overseas_life",
    "social_commentary",
    "acg_game",
)

SENSITIVITY_PRESETS: Dict[str, Dict[str, float]] = {
    "loose": {"warn": 3.25, "high": 5.00, "max_pages": 7},
    "standard": {"warn": 2.85, "high": 4.50, "max_pages": 9},
    "strict": {"warn": 2.50, "high": 4.00, "max_pages": 10},
}


def clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def logit(p: float) -> float:
    p_safe = clamp(p, 1e-6, 1.0 - 1e-6)
    return math.log(p_safe / (1.0 - p_safe))


def follower_powerlaw_floor(
    followers_count: int,
    c0: float = 0.015,
    f_ref: float = 1_000_000.0,
    gamma: float = 0.70,
    f_min: float = 10_000.0,
    p_min: float = 0.005,
    p_cap: float = 0.50,
) -> float:
    """
    Compute prior population follow-rate lower bound from follower count F_i.
    Prevents finite-sample baseline undercounting of mega-accounts.
    """
    eff_followers = max(float(followers_count or 0), f_min)
    raw = c0 * ((eff_followers / f_ref) ** gamma)
    return clamp(raw, p_min, p_cap)


def extract_following_ids(sample: Dict[str, Any]) -> Set[str]:
    seen: Set[str] = set()
    for item in sample.get("following", []) or []:
        if isinstance(item, str):
            val = item.strip()
            if val:
                seen.add(val)
        elif isinstance(item, dict):
            val = str(item.get("id") or item.get("uid") or item.get("name") or "").strip()
            if val:
                seen.add(val)
    return seen


def assign_signal_tier(weight: float, raw_b_rate: float, followers_count: int) -> str:
    """Assign Red (T1), Yellow (T2), or Gray (T3) source tier."""
    if weight >= 0.96 and raw_b_rate <= 0.02 and followers_count < 8_000_000:
        return "T1"
    if weight >= 0.60 and raw_b_rate <= 0.05 and followers_count < 12_000_000:
        return "T2"
    return "T3"


def calibrate_feature_weights(
    dataset: Dict[str, Any],
    *,
    alpha: float = 0.5,
    min_target_count: int = 3,
    min_target_rate: float = 0.08,
    baseline_exclusion_rate: float = 0.25,
    min_net_enrichment: float = 0.04,
    lor_scale: float = 0.34,
    min_weight: float = 0.20,
    max_weight: float = 1.15,
) -> Dict[str, Any]:
    """
    Screen candidate feature accounts, compute dual-source calibrated weights,
    and assign Red/Yellow/Gray tiers.
    """
    targets = dataset.get("targets", []) or []
    baselines = dataset.get("baselines", []) or []
    accounts_meta = dataset.get("accounts_meta", {}) or {}

    n_target = len(targets)
    n_baseline = len(baselines)
    if n_target == 0 or n_baseline == 0:
        raise ValueError("Dataset must contain non-empty 'targets' and 'baselines' arrays.")

    target_counts: Counter[str] = Counter()
    baseline_counts: Counter[str] = Counter()

    for sample in targets:
        for acc_id in extract_following_ids(sample):
            target_counts[acc_id] += 1

    for sample in baselines:
        for acc_id in extract_following_ids(sample):
            baseline_counts[acc_id] += 1

    all_candidates = set(target_counts.keys()) | set(baseline_counts.keys())

    baseline_exclusions: List[Dict[str, Any]] = []
    feature_matrix: List[Dict[str, Any]] = []
    dropped_candidates = 0

    for acc_id in sorted(all_candidates):
        c_t = target_counts[acc_id]
        c_b = baseline_counts[acc_id]
        meta = accounts_meta.get(acc_id, {}) or {}
        name = str(meta.get("name") or acc_id)
        category = str(meta.get("category") or "hard_politics")
        followers_count = int(meta.get("followers_count") or 100_000)
        is_utility = bool(meta.get("is_utility", False))

        raw_t_rate = c_t / n_target
        raw_b_rate = c_b / n_baseline

        p_t = (c_t + alpha) / (n_target + 2.0 * alpha)
        p_b_obs = (c_b + alpha) / (n_baseline + 2.0 * alpha)
        p_b_pop = follower_powerlaw_floor(followers_count)
        p_b_eff = max(p_b_obs, p_b_pop)
        net_enrichment = p_t - p_b_eff

        if is_utility or raw_b_rate >= baseline_exclusion_rate or (c_t >= min_target_count and p_b_obs >= p_t):
            baseline_exclusions.append(
                {
                    "id": acc_id,
                    "name": name,
                    "target_count": c_t,
                    "target_rate": round(raw_t_rate, 4),
                    "baseline_count": c_b,
                    "baseline_rate": round(raw_b_rate, 4),
                    "reason": "utility_or_high_baseline",
                }
            )
            continue

        if c_t < min_target_count or raw_t_rate < min_target_rate or net_enrichment < min_net_enrichment:
            dropped_candidates += 1
            continue

        if category not in VALID_CATEGORIES:
            category = "hard_politics"

        lor = logit(p_t) - logit(p_b_eff)
        if lor <= 0:
            dropped_candidates += 1
            continue

        support_shrink = c_t / (c_t + 2.0)
        raw_weight = lor * lor_scale * (0.85 + 0.15 * support_shrink)
        weight = round(clamp(raw_weight, min_weight, max_weight), 2)
        tier = assign_signal_tier(weight, raw_b_rate, followers_count)
        signal_color = {"T1": "red", "T2": "yellow", "T3": "gray"}[tier]

        feature_matrix.append(
            {
                "id": acc_id,
                "name": name,
                "category": category,
                "tier": tier,
                "signal_color": signal_color,
                "weight": weight,
                "followers_count": followers_count,
                "target_count": c_t,
                "target_rate": round(raw_t_rate, 4),
                "baseline_count": c_b,
                "baseline_rate": round(raw_b_rate, 4),
                "p_b_obs": round(p_b_obs, 4),
                "p_b_pop": round(p_b_pop, 4),
                "p_b_eff": round(p_b_eff, 4),
                "net_enrichment": round(net_enrichment, 4),
                "log_odds_ratio": round(lor, 4),
            }
        )

    tier_order = {"T1": 0, "T2": 1, "T3": 2}
    feature_matrix.sort(key=lambda x: (tier_order[x["tier"]], -x["weight"], -x["net_enrichment"], x["id"]))
    baseline_exclusions.sort(key=lambda x: (-x["baseline_rate"], x["id"]))

    return {
        "summary": {
            "n_target": n_target,
            "n_baseline": n_baseline,
            "total_unique_candidates": len(all_candidates),
            "selected_features": len(feature_matrix),
            "tier_counts": dict(Counter(f["tier"] for f in feature_matrix)),
            "baseline_exclusions": len(baseline_exclusions),
            "dropped_candidates": dropped_candidates,
        },
        "feature_matrix": feature_matrix,
        "baseline_exclusions": baseline_exclusions,
    }


def compute_probability_from_score(score: float, effective_hit_count: int) -> int:
    """Exact mirror of computeProbabilityFromScore in shared/radar_engine.js (v1.6.0)."""
    if effective_hit_count <= 0 or score <= 0:
        return 0
    p = 100.0 / (1.0 + math.exp(-1.35 * (score - 2.75)))
    return max(1, min(99, round(p)))


def evaluate_following(
    following_ids: Sequence[str],
    feature_matrix: Sequence[Dict[str, Any]],
    exclusion_ids: Set[str],
    *,
    friends_count: int = 200,
    preset: str = "standard",
    shared_viewer_ids: Optional[Set[str]] = None,
    exempt_reason: str = "",
) -> Dict[str, Any]:
    """
    Exact Python mirror of evaluateFollowing() in shared/radar_engine.js (v1.6.0).
    Implements Red/Yellow/Gray 3-tier scoring and objective scoring (sharedExempt = False).
    """
    thresholds = SENSITIVITY_PRESETS.get(preset, SENSITIVITY_PRESETS["standard"])
    warn_th = thresholds["warn"]
    high_th = thresholds["high"]

    feature_map = {f["id"]: f for f in feature_matrix}
    shared_set = shared_viewer_ids or set()

    excluded_count = 0
    hits_by_id: Dict[str, Dict[str, Any]] = {}
    for acc_id in following_ids:
        if acc_id in exclusion_ids:
            excluded_count += 1
            continue
        feat = feature_map.get(acc_id)
        if not feat or acc_id in hits_by_id:
            continue
        w = float(feat["weight"])
        tier = str(feat.get("tier") or ("T1" if w >= 0.96 else ("T2" if w >= 0.60 else "T3")))
        signal_color = {"T1": "red", "T2": "yellow", "T3": "gray"}.get(tier, "gray")
        hits_by_id[acc_id] = {
            "id": acc_id,
            "name": feat["name"],
            "category": feat["category"],
            "tier": tier,
            "signal_color": signal_color,
            "weight": w,
            "effective_weight": w,
            "shared_with_viewer": acc_id in shared_set,
            "shared_exempt": False,
        }

    tier_rank = {"T1": 0, "T2": 1, "T3": 2}
    hit_items = sorted(hits_by_id.values(), key=lambda x: (tier_rank.get(x["tier"], 9), -x["weight"]))

    t1_by_cat: Dict[str, List[float]] = defaultdict(list)
    t2_by_cat: Dict[str, List[float]] = defaultdict(list)
    t3_by_cat: Dict[str, List[float]] = defaultdict(list)
    red_count = 0
    yellow_count = 0
    gray_count = 0
    yellow_categories: Set[str] = set()

    for item in hit_items:
        ew = item["effective_weight"]
        if ew <= 0:
            continue
        cat = item["category"]
        if item["tier"] == "T1":
            t1_by_cat[cat].append(ew)
            red_count += 1
        elif item["tier"] == "T2":
            t2_by_cat[cat].append(ew)
            yellow_categories.add(cat)
            yellow_count += 1
        else:
            t3_by_cat[cat].append(ew)
            gray_count += 1

    red_sum = 0.0
    for weights in t1_by_cat.values():
        weights.sort(reverse=True)
        for idx, w in enumerate(weights):
            m = 1.0 if idx < 2 else (0.85 if idx == 2 else 0.70)
            red_sum += w * m

    yellow_raw = 0.0
    for weights in t2_by_cat.values():
        weights.sort(reverse=True)
        for idx, w in enumerate(weights):
            m = 1.0 if idx == 0 else (0.88 if idx == 1 else (0.72 if idx == 2 else 0.58))
            yellow_raw += w * m

    gray_raw = 0.0
    for weights in t3_by_cat.values():
        weights.sort(reverse=True)
        for idx, w in enumerate(weights):
            m = 1.0 if idx == 0 else (0.70 if idx == 1 else 0.50)
            gray_raw += w * m

    eff_friends = max(int(friends_count or 0), len(following_ids))
    log_ratio = max(0.0, math.log(max(eff_friends, 150) / 350.0))

    yellow_sat = 2.8 * math.log(1.0 + yellow_raw / 2.8) if yellow_raw > 0 else 0.0
    gray_sat = 0.80 * math.log(1.0 + gray_raw / 0.80) if gray_raw > 0 else 0.0
    yellow_eff = yellow_sat / (1.0 + 0.10 * log_ratio) if yellow_raw > 0 else 0.0
    gray_eff = gray_sat / (1.0 + 0.35 * log_ratio) if gray_raw > 0 else 0.0

    raw_score = red_sum + yellow_sat + gray_sat
    score = red_sum + yellow_eff + gray_eff

    # Specificity Gate: pure Gray or shallow Yellow without any Red anchor cannot cross warnThreshold
    if score > 0 and red_count == 0 and not (yellow_count >= 4 and len(yellow_categories) >= 3):
        score = min(score, max(0.0, warn_th - 0.20))
    score = round(score, 2)

    effective_hit_count = sum(1 for item in hit_items if item["effective_weight"] > 0)
    if exempt_reason or effective_hit_count <= 0 or score <= 0:
        level = "none"
        probability = 0
    else:
        probability = compute_probability_from_score(score, effective_hit_count)
        if score >= high_th:
            level = "high"
        elif score >= warn_th:
            level = "warn"
        else:
            level = "low"

    return {
        "friends_count": eff_friends,
        "scanned_count": len(following_ids),
        "excluded_count": excluded_count,
        "matched_count": len(hit_items),
        "effective_hit_count": effective_hit_count,
        "tier_counts": {"T1": red_count, "T2": yellow_count, "T3": gray_count},
        "is_gray_only": len(hit_items) > 0 and red_count == 0 and yellow_count == 0 and gray_count > 0,
        "red_sum": round(red_sum, 3),
        "yellow_eff": round(yellow_eff, 3),
        "gray_eff": round(gray_eff, 3),
        "raw_score": round(raw_score, 2),
        "score": score,
        "probability": probability,
        "level": level,
        "exempt_reason": exempt_reason,
    }


def build_synthetic_demo_dataset() -> Dict[str, Any]:
    """
    Build a 100% synthetic anonymized dataset using strictly fictional placeholder IDs.
    """
    accounts_meta = {
        "demo_utility_bot": {"name": "demo_utility_bot", "category": "utility", "followers_count": 30_000_000, "is_utility": True},
        "demo_tech_public": {"name": "demo_tech_public", "category": "macro_tech_econ", "followers_count": 4_500_000},
        "demo_red_politics": {"name": "demo_red_politics", "category": "hard_politics", "followers_count": 420_000},
        "demo_red_overseas": {"name": "demo_red_overseas", "category": "overseas_life", "followers_count": 310_000},
        "demo_red_military": {"name": "demo_red_military", "category": "military", "followers_count": 380_000},
        "demo_yellow_geopol": {"name": "demo_yellow_geopol", "category": "geopolitics", "followers_count": 1_800_000},
        "demo_yellow_social": {"name": "demo_yellow_social", "category": "social_commentary", "followers_count": 2_200_000},
        "demo_yellow_law": {"name": "demo_yellow_law", "category": "law_civic", "followers_count": 1_400_000},
        "demo_gray_media": {"name": "demo_gray_media", "category": "geopolitics", "followers_count": 22_000_000},
        "demo_gray_culture": {"name": "demo_gray_culture", "category": "history_culture", "followers_count": 16_000_000},
        "demo_noise_once": {"name": "demo_noise_once", "category": "social_commentary", "followers_count": 90_000},
    }

    targets: List[Dict[str, Any]] = []
    for i in range(1, 31):
        following = ["demo_utility_bot"]
        if i <= 16:
            following.append("demo_red_politics")
        if i <= 14:
            following.append("demo_red_overseas")
        if i <= 12:
            following.append("demo_red_military")
        if i <= 11:
            following.append("demo_yellow_geopol")
        if i <= 10:
            following.append("demo_yellow_social")
        if i <= 8:
            following.append("demo_yellow_law")
        if i <= 10:
            following.append("demo_gray_media")
        if i <= 7:
            following.append("demo_gray_culture")
        if i % 5 == 0:
            following.append("demo_tech_public")
        if i == 1:
            following.append("demo_noise_once")
        targets.append({"id": f"demo_target_{i:02d}", "friends_count": 380 + i * 10, "following": following})

    baselines: List[Dict[str, Any]] = []
    for j in range(1, 51):
        following = []
        if j <= 35:
            following.append("demo_utility_bot")
        if j <= 18:
            following.append("demo_tech_public")
        if j <= 4:
            following.append("demo_gray_media")
        if j <= 3:
            following.append("demo_gray_culture")
        if j == 1:
            following.append("demo_yellow_social")
        baselines.append({"id": f"demo_baseline_{j:02d}", "friends_count": 260 + j * 15, "following": following})

    return {
        "targets": targets,
        "baselines": baselines,
        "accounts_meta": accounts_meta,
    }


def run_demo() -> None:
    dataset = build_synthetic_demo_dataset()
    result = calibrate_feature_weights(dataset)
    summary = result["summary"]
    features = result["feature_matrix"]
    exclusions = {x["id"] for x in result["baseline_exclusions"]}

    print("=== Weibo Follow Law v1.6.0: RYG 3-Tier Calibration & Scoring Demo (Synthetic Data) ===")
    print(
        f"Samples: Target N={summary['n_target']}, Baseline N={summary['n_baseline']} | "
        f"Selected Features={summary['selected_features']} ({summary['tier_counts']}), "
        f"Baseline Exclusions={summary['baseline_exclusions']}, "
        f"Dropped={summary['dropped_candidates']}\n"
    )

    print("1) Auto-identified Baseline Exclusions (excluded before scoring):")
    for ex in result["baseline_exclusions"]:
        print(
            f"   - {ex['name']:20s} | Target={ex['target_count']}/{summary['n_target']} ({ex['target_rate']:.1%}) "
            f"| Baseline={ex['baseline_count']}/{summary['n_baseline']} ({ex['baseline_rate']:.1%})"
        )

    print("\n2) Calibrated Feature Weights & RYG Tiers:")
    header = f"   {'Account':20s} {'Tier':4s} {'Cat':17s} {'T_rate':>7s} {'B_eff':>7s} {'LOR':>6s} {'Weight':>6s}"
    print(header)
    print("   " + "-" * (len(header) - 3))
    for f in features:
        print(
            f"   {f['name']:20s} {f['tier']:4s} {f['category']:17s} {f['target_rate']:7.1%} "
            f"{f['p_b_eff']:7.1%} {f['log_odds_ratio']:6.2f} {f['weight']:6.2f}"
        )

    print("\n3) User Scoring & Anti-False-Positive Verification (Standard Thresholds: warn=2.85, high=4.50):")
    scenarios = [
        (
            "Scenario A: Ordinary user (utility + tech public + 1 gray media)",
            ["demo_utility_bot", "demo_tech_public", "demo_gray_media"],
            280,
            None,
        ),
        (
            "Scenario B: Pure gray-tier hits (2 gray media sources -> capped, never warns)",
            ["demo_gray_media", "demo_gray_culture"],
            300,
            None,
        ),
        (
            "Scenario C: High-following passerby (friends=5000, 1 yellow + 1 gray media)",
            ["demo_yellow_social", "demo_gray_media"],
            5000,
            None,
        ),
        (
            "Scenario D: High-following target with Red anchors (friends=2500, Red immune to dilution)",
            [
                "demo_red_politics",
                "demo_red_overseas",
                "demo_red_military",
                "demo_yellow_geopol",
                "demo_gray_media",
            ],
            2500,
            None,
        ),
        (
            "Scenario E: Objective scoring with shared viewer follows (sharedWithViewer UI-only, no exemption)",
            [
                "demo_red_politics",
                "demo_red_overseas",
                "demo_yellow_geopol",
                "demo_yellow_social",
                "demo_gray_media",
            ],
            360,
            {"demo_red_politics", "demo_gray_media"},
        ),
    ]
    for title, follow_list, friends_cnt, shared_ids in scenarios:
        ev = evaluate_following(
            follow_list,
            features,
            exclusions,
            friends_count=friends_cnt,
            shared_viewer_ids=shared_ids,
        )
        print(
            f"   - {title}\n"
            f"     hits={ev['effective_hit_count']} {ev['tier_counts']} (excluded={ev['excluded_count']}), "
            f"red={ev['red_sum']}, yellow_eff={ev['yellow_eff']}, gray_eff={ev['gray_eff']}, "
            f"score={ev['score']}, level={ev['level']}, gray_only={ev['is_gray_only']}, prob={ev['probability']}%"
        )


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Calibrate follow-list feature weights (v1.6.0 RYG) and verify anti-false-positive scoring."
    )
    parser.add_argument("--demo", action="store_true", help="Run built-in synthetic anonymized demonstration.")
    parser.add_argument("--input", type=str, help="Path to anonymized JSON dataset.")
    parser.add_argument("--output", type=str, help="Optional path to write calibrated JSON output.")
    parser.add_argument("--alpha", type=float, default=0.5, help="Jeffreys/Laplace smoothing alpha (default: 0.5).")
    parser.add_argument("--min-target-count", type=int, default=3, help="Minimum target occurrences (default: 3).")
    parser.add_argument("--min-target-rate", type=float, default=0.08, help="Minimum target rate (default: 0.08).")
    parser.add_argument(
        "--baseline-exclusion-rate",
        type=float,
        default=0.25,
        help="Baseline rate above which accounts move to exclusions (default: 0.25).",
    )
    parser.add_argument(
        "--min-net-enrichment",
        type=float,
        default=0.04,
        help="Minimum net enrichment (p_T - p_B_eff) to retain feature (default: 0.04).",
    )
    parser.add_argument("--lor-scale", type=float, default=0.34, help="Log-odds ratio scaling factor (default: 0.34).")
    return parser.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)
    if args.demo or not args.input:
        if not args.demo and not args.input:
            print("Tip: pass --demo for synthetic demo or --input <file.json> for custom data.\n", file=sys.stderr)
        run_demo()
        return 0

    input_path = Path(args.input)
    dataset = json.loads(input_path.read_text(encoding="utf-8"))
    result = calibrate_feature_weights(
        dataset,
        alpha=args.alpha,
        min_target_count=args.min_target_count,
        min_target_rate=args.min_target_rate,
        baseline_exclusion_rate=args.baseline_exclusion_rate,
        min_net_enrichment=args.min_net_enrichment,
        lor_scale=args.lor_scale,
    )

    payload = json.dumps(result, ensure_ascii=False, indent=2)
    if args.output:
        Path(args.output).write_text(payload + "\n", encoding="utf-8")
        print(f"Calibrated output written to {args.output}")
    else:
        print(payload)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
