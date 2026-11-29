"""Interpret primary heater observations and analyze contiguous state changes."""

from statistics import mean, median, pstdev

ACTIVE_STAGES = ("STAGE_1", "STAGE_2", "STAGE_3")
KNOWN_STAGES = ("OFF", *ACTIVE_STAGES)


def reported_stage(raw):
    code = (raw or "").strip()
    return code if code in KNOWN_STAGES else None


def heater_state(raw, recorded):
    raw = (raw or "").strip()
    if raw:
        if raw == "OFF":
            return "OFF"
        return "ON" if raw in ACTIVE_STAGES else None
    recorded = (recorded or "").strip().upper()
    return recorded if recorded in ("ON", "OFF") else None


def known_intervals(points, gap_seconds):
    for (start, state), (end, _) in zip(points, points[1:]):
        if state and 0 < (end - start).total_seconds() <= gap_seconds:
            yield start, end, state


def stage_changes(points, gap_seconds):
    for (start, stage), (end, following) in zip(points, points[1:]):
        if (stage in ACTIVE_STAGES and following in ACTIVE_STAGES and stage != following
                and 0 < (end - start).total_seconds() <= gap_seconds):
            yield f"{stage}_to_{following}"


def stage_usage(seconds, elapsed):
    known = sum(seconds.values())
    return {
        "known_seconds": known,
        "coverage": known / elapsed if elapsed else None,
        "stages": {
            stage: {"on_seconds": seconds.get(stage, 0) if known else None,
                    "duty": seconds.get(stage, 0) / known if known else None}
            for stage in ACTIVE_STAGES
        },
    }


def observed_cycles(points, gap_seconds):
    transitions = {"off_to_on": 0, "on_to_off": 0}
    runs = {"ON": [], "OFF": []}
    cycles = []
    run_start = on_start = None
    for (start, state), (end, following) in zip(points, points[1:]):
        if not state or not following or not 0 < (end - start).total_seconds() <= gap_seconds:
            run_start = on_start = None
        elif state != following:
            transition = "off_to_on" if following == "ON" else "on_to_off"
            transitions[transition] += 1
            if run_start is not None:
                runs[state].append((run_start, end))
            run_start = end
            if following == "ON":
                if on_start is not None:
                    cycles.append((on_start, end))
                on_start = end
    return transitions, runs, cycles


def duration_stats(spans):
    seconds = [(end - start).total_seconds() for start, end in spans]
    return {
        "count": len(seconds),
        "min_seconds": min(seconds) if seconds else None,
        "max_seconds": max(seconds) if seconds else None,
        "mean_seconds": mean(seconds) if seconds else None,
        "median_seconds": median(seconds) if seconds else None,
        "stdev_seconds": pstdev(seconds) if seconds else None,
    }
