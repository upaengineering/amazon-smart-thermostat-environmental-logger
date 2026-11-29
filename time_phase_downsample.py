"""Compare a one-minute thermostat CSV with causal five- and ten-minute grids."""

import argparse
import bisect
import csv
import json
import math
import sys
from collections import Counter
from datetime import timedelta
from pathlib import Path
from statistics import mean

from analyze import FIELDS, SCALES, number, timestamp
from heater_analysis import ACTIVE_STAGES, heater_state, observed_cycles, reported_stage, stage_usage

EXTRA = ("analysis_target_time", "analysis_source_age_s", "analysis_selection")
SOURCE_GAP_SECONDS = 120


def parse_time(value):
    result = timestamp(value.strip())
    if result is None:
        raise ValueError("expected an ISO 8601 timestamp with a UTC offset")
    return result


def iso(value):
    return value.isoformat().replace("+00:00", "Z")


def select_grid(times, period_seconds, phase_seconds, max_age_seconds, origin):
    """Yield (target time, accepted source index or None, source age in seconds).

    Source times must be sorted. Only targets within the raw time window count.
    """
    if not times:
        return
    if period_seconds <= 0 or not 0 <= phase_seconds < period_seconds:
        raise ValueError("invalid period/phase")
    if not math.isfinite(max_age_seconds) or max_age_seconds < 0:
        raise ValueError("max age must be finite and nonnegative")
    base = origin + timedelta(seconds=phase_seconds)
    n = math.ceil((times[0] - base).total_seconds() / period_seconds)
    target = base + timedelta(seconds=n * period_seconds)
    while target <= times[-1]:
        index = bisect.bisect_right(times, target) - 1
        age = (target - times[index]).total_seconds()
        yield target, index if age <= max_age_seconds else None, age
        target += timedelta(seconds=period_seconds)


def load_source(path, start=None, end=None):
    records = {}
    with path.open(newline="", encoding="utf-8-sig") as handle:
        reader = csv.DictReader(handle, strict=True)
        fields = reader.fieldnames or []
        if len(set(field.strip() for field in fields)) != len(fields):
            raise ValueError("CSV has duplicate column names")
        if not set(FIELDS).issubset(fields) or set(EXTRA) & set(fields):
            raise ValueError("Use an original logger CSV with the seven base columns and no analysis_* columns")
        for row in reader:
            if None in row:
                raise ValueError(f"CSV line {reader.line_num}: unexpected extra columns")
            try:
                collected = parse_time(row["timestamp"] or "")
            except ValueError as error:
                raise ValueError(f"CSV line {reader.line_num}: invalid timestamp ({error})") from error
            if (start is None or collected >= start) and (end is None or collected <= end):
                records[collected] = row  # Keep the last input row at a duplicate time.
    if len(records) < 2:
        raise ValueError("At least two distinct source observations are required")
    times = sorted(records)
    return fields, times, [records[time] for time in times]


def segment_ids(times, values, units=None):
    """Group adjacent usable observations without crossing a source acquisition gap."""
    segments = []
    segment = 0
    for index, value in enumerate(values):
        if value is None:
            segments.append(None)
            continue
        if index and (values[index - 1] is None
                      or (times[index] - times[index - 1]).total_seconds() > SOURCE_GAP_SECONDS
                      or (units is not None and units[index] != units[index - 1])):
            segment += 1
        segments.append(segment)
    return segments


def change_count(observations, values, segments):
    return sum(
        left is not None and right is not None
        and segments[left] is not None and segments[left] == segments[right]
        and values[left] != values[right]
        for (_, left, _), (_, right, _) in zip(observations, observations[1:])
    )


def heater_intervals(observations, heater, stages, acquisition_segments):
    for (start, left, _), (end, right, _) in zip(observations, observations[1:]):
        if (left is not None and right is not None
                and heater[left] is not None and heater[right] is not None
                and acquisition_segments[left] == acquisition_segments[right]):
            yield start, end, heater[left] == "ON", stages[left]


def common_heater_time(reference, phase):
    """Measure the overlap and the ON seconds for both series on that overlap."""
    known = reference_on = phase_on = 0.0
    stage_seconds = Counter()
    i = j = 0
    while i < len(reference) and j < len(phase):
        first_start, first_end, first_on, _ = reference[i]
        second_start, second_end, second_on, stage = phase[j]
        seconds = (min(first_end, second_end) - max(first_start, second_start)).total_seconds()
        if seconds > 0:
            known += seconds
            reference_on += seconds * first_on
            phase_on += seconds * second_on
            if stage:
                stage_seconds[stage] += seconds
        if first_end <= second_end:
            i += 1
        if second_end <= first_end:
            j += 1
    return known, reference_on, phase_on, stage_seconds


def ratio(numerator, denominator):
    return numerator / denominator if denominator else None


def heater_detection(observations, times, heater, segments, reference_events, reference_runs):
    observed = 0
    matched = set()
    for (_, left, _), (_, right, _) in zip(observations, observations[1:]):
        if (left is None or right is None or segments[left] is None
                or segments[left] != segments[right] or heater[left] == heater[right]):
            continue
        observed += 1
        first = bisect.bisect_right(reference_events, times[left])
        last = bisect.bisect_right(reference_events, times[right])
        if last == first + 1:
            matched.add(reference_events[first])

    metrics = {
        "heater_transitions": observed,
        "heater_transitions_detected": len(matched),
        "heater_transition_retention": ratio(len(matched), len(reference_events)),
    }
    for state, runs in reference_runs.items():
        count = sum(start in matched and end in matched for start, end in runs)
        metrics[f"heater_{state.lower()}_intervals_detected"] = count
        metrics[f"heater_{state.lower()}_interval_detection_rate"] = ratio(count, len(runs))
    return metrics


def measure(observations, values, reports, segments):
    selected = [index for _, index, _ in observations if index is not None]
    metrics = {"samples": len(selected), "missing": len(observations) - len(selected)}
    for name in ("temperature", "humidity"):
        metrics[f"{name}_report_times"] = len(
            {reports[name][index] for index in selected if reports[name][index] is not None}
        )
        metrics[f"{name}_value_changes"] = change_count(observations, values[name], segments[name])
    metrics["heater_raw_transitions"] = (
        change_count(observations, values["heater"], segments["heater"]) if values["heater"] is not None else None
    )
    return metrics


def compare(fields, times, rows, max_age_seconds, periods, origin):
    def column(name):
        return [(row.get(name) or "").strip() for row in rows]

    scales = [SCALES.get(value.upper()) for value in column("temperature_scale")]
    temperatures = [number(value) if scale else None for value, scale in zip(column("temperature"), scales)]
    humidity = [value if value is not None and 0 <= value <= 100 else None
                for value in map(number, column("humidity"))]
    raw = [value or None for value in column("heater_raw")] if "heater_raw" in fields else None
    heater = [heater_state(row.get("heater_raw"), row.get("heater")) for row in rows]
    stages = [reported_stage(row.get("heater_raw")) for row in rows]
    active = [stage if stage in ACTIVE_STAGES else None for stage in stages]
    active_segments = segment_ids(times, active)
    reports = {}
    for name in ("temperature", "humidity"):
        reported = [timestamp(value) for value in column(f"{name}_sample")]
        reports[name] = [report if report is not None and report <= collected else None
                         for report, collected in zip(reported, times)]

    acquisition_segments = segment_ids(times, [True] * len(times))
    values = {"temperature": temperatures, "humidity": humidity, "heater": raw}
    segments = {
        "temperature": segment_ids(times, temperatures, scales),
        "humidity": segment_ids(times, humidity),
        "heater": segment_ids(times, raw) if raw is not None else None,
    }
    source = [(time, index, 0) for index, time in enumerate(times)]
    duration = (times[-1] - times[0]).total_seconds()
    reference_intervals = list(heater_intervals(source, heater, stages, acquisition_segments))
    state_segments = segment_ids(times, heater)
    reference_events = [times[index] for index in range(1, len(times))
                        if state_segments[index] is not None and state_segments[index] == state_segments[index - 1]
                        and heater[index] != heater[index - 1]]
    _, reference_runs, _ = observed_cycles(list(zip(times, heater)), SOURCE_GAP_SECONDS)

    def metrics_for(observations):
        metrics = measure(observations, values, reports, segments)
        phase_intervals = list(heater_intervals(observations, heater, stages, acquisition_segments))
        known, reference_on, phase_on, stage_seconds = common_heater_time(reference_intervals, phase_intervals)
        metrics.update(heater_detection(observations, times, heater, state_segments, reference_events, reference_runs))
        metrics.update(
            heater_duty=ratio(phase_on, known),
            heater_reference_duty_on_common_time=ratio(reference_on, known),
            heater_duty_error=ratio(phase_on - reference_on, known),
            heater_coverage=known / duration,
            heater_covered_seconds=known,
            heater_stage_changes=change_count(observations, active, active_segments) if raw is not None else None,
        )
        usage = stage_usage(stage_seconds, duration)
        metrics["heater_stage_coverage"] = usage["coverage"]
        for name, totals in usage["stages"].items():
            metrics[f"heater_{name.lower()}_on_seconds"] = totals["on_seconds"]
            metrics[f"heater_{name.lower()}_duty"] = totals["duty"]
        return metrics

    reference = metrics_for(source)
    # Estimate nominal missed one-minute slots from acquisition spacing.
    reference["missing"] = sum(
        max(0, math.floor((end - start).total_seconds() / 60 + 0.5) - 1)
        for start, end in zip(times, times[1:])
    )
    retention_metrics = [f"{name}_{kind}" for name in ("temperature", "humidity")
                         for kind in ("report_times", "value_changes")]
    for name in retention_metrics:
        reference[f"{name}_retention"] = ratio(reference[name], reference[name])

    for minutes in periods:
        for phase in range(0, minutes * 60, 60):
            observations = list(select_grid(times, minutes * 60, phase, max_age_seconds, origin))
            metrics = metrics_for(observations)
            for name in retention_metrics:
                metrics[f"{name}_retention"] = ratio(metrics[name], reference[name])
            yield reference, minutes, phase, observations, metrics


def summarize_phases(outputs):
    summary = {}
    for minutes in sorted({output["period_minutes"] for output in outputs}):
        phases = [output["metrics"] for output in outputs if output["period_minutes"] == minutes]
        metrics = {}
        for name in phases[0]:
            values = [phase[name] for phase in phases if phase[name] is not None]
            metrics[name] = {
                "min": min(values) if values else None,
                "max": max(values) if values else None,
                "mean": mean(values) if values else None,
                "defined_phases": len(values),
            }
        summary[str(minutes)] = metrics
    return summary


def acquisition_cadence(times):
    spacing = [(second - first).total_seconds() for first, second in zip(times, times[1:])]
    near_minute = sum(45 <= seconds <= 75 for seconds in spacing)
    near_five_minutes = sum(255 <= seconds <= 345 for seconds in spacing)
    irregular = len(spacing) - near_minute
    warnings = []
    if near_minute and near_five_minutes:
        warnings.append("Suspected mixed one- and five-minute acquisition. Select a single one-minute window.")
    if irregular:
        warnings.append(f"{irregular} acquisition interval(s) outside 45–75 s in the selected source window.")
    return {
        "near_one_minute": near_minute, "near_five_minutes": near_five_minutes,
        "irregular_for_one_minute": irregular,
        "min_seconds": min(spacing), "max_seconds": max(spacing), "mean_seconds": mean(spacing),
        "warnings": warnings,
    }


def run(input_csv, output_dir, max_age_seconds, periods, origin=None, *, start=None, end=None):
    if not math.isfinite(max_age_seconds) or not 0 <= max_age_seconds < min(periods) * 60:
        raise ValueError("max-age-seconds must be finite, nonnegative and shorter than the sampling period")
    if start is not None and end is not None and start >= end:
        raise ValueError("start must be earlier than end")
    fields, times, rows = load_source(input_csv, start, end)
    cadence = acquisition_cadence(times)
    origin = origin if origin is not None else times[0].replace(second=0, microsecond=0)
    output_dir.mkdir(parents=True, exist_ok=False)
    outputs = []
    phases = compare(fields, times, rows, max_age_seconds, periods, origin)
    for reference, minutes, phase, observations, metrics in phases:
        filename = f"sample_{minutes}min_phase_{phase:03d}s.csv"
        with (output_dir / filename).open("w", newline="", encoding="utf-8") as handle:
            writer = csv.DictWriter(handle, fieldnames=[*fields, *EXTRA])
            writer.writeheader()
            for target, index, age in observations:
                row = dict(rows[index]) if index is not None else {}
                row.update(
                    analysis_target_time=iso(target),
                    analysis_source_age_s=f"{age:.6f}",
                    analysis_selection="selected" if index is not None else "missing",
                )
                writer.writerow(row)
        outputs.append({"file": filename, "period_minutes": minutes, "phase_seconds": phase, "metrics": metrics})
    manifest = {
        "method": "causal_asof_no_interpolation",
        "origin": iso(origin),
        "max_age_seconds": max_age_seconds,
        "source_gap_seconds": SOURCE_GAP_SECONDS,
        "source_window": [iso(times[0]), iso(times[-1])],
        "requested_window": [iso(value) if value is not None else None for value in (start, end)],
        "window_seconds": (times[-1] - times[0]).total_seconds(),
        "cadence": cadence,
        "heater_raw_available": "heater_raw" in fields,
        "heater_state_source": "heater_raw_with_legacy_fallback" if "heater_raw" in fields else "legacy_heater",
        "on_raw_stages": list(ACTIVE_STAGES),
        "reference": reference,
        "outputs": outputs,
        "phase_summary": summarize_phases(outputs),
        "limitations": [
            "STAGE_1 was observed on the tested thermostat. STAGE_2/3 are unverified schema candidates.",
            "Events missed by the one-minute observations cannot be recovered.",
            "Simulated thinning cannot establish how changing the actual poll cadence affects upstream reports.",
        ],
    }
    (output_dir / "analysis_manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return cadence["warnings"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input_csv", type=Path)
    parser.add_argument("output_dir", type=Path)
    parser.add_argument("--max-age-seconds", type=float, default=90)
    parser.add_argument("--period-minutes", type=int, nargs="+", choices=[5, 10], default=[5, 10])
    parser.add_argument("--origin", help="ISO timestamp with offset. Default is the first UTC minute.")
    parser.add_argument("--start", help="Start of the selected source window, in ISO 8601 with offset")
    parser.add_argument("--end", help="End of the selected source window, in ISO 8601 with offset")
    args = parser.parse_args()
    try:
        warnings = run(
            args.input_csv, args.output_dir, args.max_age_seconds, tuple(dict.fromkeys(args.period_minutes)),
            parse_time(args.origin) if args.origin else None,
            start=parse_time(args.start) if args.start else None, end=parse_time(args.end) if args.end else None,
        )
    except (ValueError, OSError, csv.Error) as error:
        parser.exit(2, f"{error}\n")
    for warning in warnings:
        print(f"Warning: {warning}", file=sys.stderr)


if __name__ == "__main__":
    main()
