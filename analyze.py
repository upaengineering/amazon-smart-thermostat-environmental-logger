"""Analyze an exported thermostat CSV locally."""

import argparse
import csv
import json
import math
import re
from collections import Counter
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from statistics import mean, median

from heater_analysis import (
    duration_stats, heater_state, known_intervals, observed_cycles, reported_stage, stage_changes, stage_usage,
)

FIELDS = (
    "timestamp", "temperature", "temperature_scale", "humidity", "heater",
    "temperature_sample", "humidity_sample",
)
SCALES = {"C": "CELSIUS", "°C": "CELSIUS", "CELSIUS": "CELSIUS",
          "F": "FAHRENHEIT", "°F": "FAHRENHEIT", "FAHRENHEIT": "FAHRENHEIT"}
ISO = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}"
    r"(?:\.[0-9]+)?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])"
)


@dataclass(frozen=True)
class Sample:
    timestamp: datetime
    temperature: float | None
    temperature_scale: str | None
    humidity: float | None
    heater: str | None
    temperature_sample: datetime | None
    humidity_sample: datetime | None
    heater_raw: str | None = None
    heater_conflict: bool = False
    cooler: str | None = None
    cooler_raw: str | None = None
    cooler_recorded: bool = False
    cooler_conflict: bool = False


def timestamp(value):
    if not ISO.fullmatch(value):
        return None
    try:
        return datetime.fromisoformat(value).astimezone(UTC)
    except (ValueError, OverflowError):
        return None


def number(value):
    try:
        result = float(value)
    except ValueError:
        return None
    return result if math.isfinite(result) else None


def load_csv(path):
    samples = []
    with open(path, encoding="utf-8-sig", newline="") as source:
        reader = csv.DictReader(source, strict=True)
        if not reader.fieldnames or not set(FIELDS).issubset(reader.fieldnames):
            raise ValueError("CSV is missing one or more required columns")
        if len(set(reader.fieldnames)) != len(reader.fieldnames):
            raise ValueError("CSV has duplicate column names")
        for row in reader:
            cells = {key: (row[key] or "").strip() for key in FIELDS}
            collected = timestamp(cells["timestamp"])
            if collected is None:
                raise ValueError(f"Invalid collection timestamp at CSV line {reader.line_num}")
            scale = SCALES.get(cells["temperature_scale"].upper())
            humidity = number(cells["humidity"])
            raw = row.get("heater_raw") or None
            recorded = heater_state(None, cells["heater"])
            heater = heater_state(raw, recorded)
            cool_raw = (row.get("cooler_raw") or "").strip() or None
            cool_value = (row.get("cooler") or "").strip()
            cool_recorded = heater_state(None, cool_value)
            cooler = heater_state(cool_raw, cool_recorded)
            samples.append(Sample(
                collected,
                number(cells["temperature"]) if scale else None,
                scale,
                humidity if humidity is not None and 0 <= humidity <= 100 else None,
                heater,
                timestamp(cells["temperature_sample"]),
                timestamp(cells["humidity_sample"]),
                raw,
                bool(raw and raw.strip() and recorded is not None and recorded != heater),
                cooler=cooler,
                cooler_raw=cool_raw,
                cooler_recorded=bool(cool_raw or cool_value),
                cooler_conflict=bool(cool_raw and cool_recorded is not None and cool_recorded != cooler),
            ))
    return sorted(samples, key=lambda sample: sample.timestamp)


def intervals(samples):
    for sample, following in zip(samples, samples[1:]):
        seconds = (following.timestamp - sample.timestamp).total_seconds()
        yield sample, following, seconds


def activity_summary(samples, gap_seconds, duration, channel):
    recorded = channel == "heater" or any(sample.cooler_recorded for sample in samples)
    points = [(sample.timestamp, getattr(sample, channel)) for sample in samples]
    stages = [(sample.timestamp, reported_stage(getattr(sample, f"{channel}_raw"))) for sample in samples]
    stage_seconds = Counter()
    for start, end, stage in known_intervals(stages, gap_seconds):
        stage_seconds[stage] += (end - start).total_seconds()
    level_changes = Counter(stage_changes(stages, gap_seconds))
    transitions, runs, periods = observed_cycles(points, gap_seconds)
    cycle = duration_stats(periods)
    known_seconds = on_seconds = 0
    hourly = {}
    if duration > 0 and recorded:
        first, last = points[0][0], points[-1][0]
        hour = first.replace(minute=0, second=0, microsecond=0)
        while hour < last:
            end = hour + min(last - hour, timedelta(hours=1))
            start = max(hour, first)
            hourly[hour] = {
                "start": start, "end": end, "elapsed_seconds": (end - start).total_seconds(),
                "known_seconds": 0, "on_seconds": 0,
            }
            hour = end
    for start, end, state in known_intervals(points, gap_seconds):
        seconds = (end - start).total_seconds()
        known_seconds += seconds
        if state == "ON":
            on_seconds += seconds
        while start < end:
            hour = start.replace(minute=0, second=0, microsecond=0)
            next_start = min(end, hourly[hour]["end"])
            seconds = (next_start - start).total_seconds()
            hourly[hour]["known_seconds"] += seconds
            if state == "ON":
                hourly[hour]["on_seconds"] += seconds
            start = next_start

    for hour in hourly.values():
        known = hour["known_seconds"]
        hour["duty"] = hour["on_seconds"] / known if known else None
        hour["coverage"] = known / hour["elapsed_seconds"]
    summary = {
        "duty": on_seconds / known_seconds if known_seconds else None,
        "known_seconds": known_seconds,
        "coverage": known_seconds / duration if duration and recorded else None,
        "on_seconds": on_seconds if known_seconds else None,
        "transitions": transitions,
        "on_runs": duration_stats(runs["ON"]),
        "off_runs": duration_stats(runs["OFF"]),
        "cycle_periods": cycle,
        "observed_cph": 3600 / cycle["mean_seconds"] if cycle["count"] else None,
        "hourly": list(hourly.values()),
        "stage_usage": stage_usage(stage_seconds, duration if recorded else 0),
        "stage_changes": level_changes,
        "stage_change_count": level_changes.total(),
    }

    return {f"{channel}_{key}": value for key, value in summary.items()}


def report_statistics(samples, name, gap_seconds):
    sample_field = f"{name}_sample"
    stamps = [getattr(sample, sample_field) for sample in samples]
    ages = [(sample.timestamp - report).total_seconds() for sample, report in zip(samples, stamps) if report]
    valid_ages = sorted(age for age in ages if age >= 0)
    updates = []
    backwards = changes = same_time_changes = unchanged_updates = 0
    for left, right, gap in intervals(samples):
        if not 0 < gap <= gap_seconds:
            continue
        a, b = getattr(left, name), getattr(right, name)
        comparable = a is not None and b is not None
        if name == "temperature":
            comparable = comparable and left.temperature_scale == right.temperature_scale
        changed = comparable and a != b
        changes += changed
        first, following = getattr(left, sample_field), getattr(right, sample_field)
        if first is None or following is None:
            continue
        backwards += following < first
        same_time_changes += changed and following == first
        if following > first and first <= left.timestamp and following <= right.timestamp:
            updates.append((following - first).total_seconds())
            unchanged_updates += comparable and not changed

    age_p95 = None
    if valid_ages:
        position = 0.95 * (len(valid_ages) - 1)
        lower = math.floor(position)
        age_p95 = valid_ages[lower] + (valid_ages[math.ceil(position)] - valid_ages[lower]) * (position - lower)
    return {
        "distinct_report_times": len({item for item in stamps if item is not None}),
        "update_interval_seconds": (
            {"mean": mean(updates), "median": median(updates), "min": min(updates), "max": max(updates)}
            if updates else None
        ),
        "value_changes": changes,
        "sample_age_seconds": (
            {"median": median(valid_ages), "p95": age_p95, "max": valid_ages[-1]} if valid_ages else None
        ),
        "backwards_reports": backwards,
        "future_reports": len(ages) - len(valid_ages),
        "same_report_time_value_changes": same_time_changes,
        "report_updates_with_unchanged_value": unchanged_updates,
    }


def psychrometrics(samples, max_age_seconds, max_skew_seconds):
    output = []
    for sample in samples:
        temp = sample.temperature
        if temp is not None and sample.temperature_scale == "FAHRENHEIT":
            temp = (temp - 32) * 5 / 9
        vapor = absolute = dew = None
        if (temp is not None and -40 <= temp <= 50 and sample.humidity is not None and 0 < sample.humidity <= 100
                and sample.temperature_sample is not None and sample.humidity_sample is not None
                and all(0 <= (sample.timestamp - report).total_seconds() <= max_age_seconds
                        for report in (sample.temperature_sample, sample.humidity_sample))
                and abs((sample.temperature_sample - sample.humidity_sample).total_seconds()) <= max_skew_seconds):
            gamma = 17.62 * temp / (243.12 + temp) + math.log(sample.humidity) - math.log(100)
            vapor = 6.112 * math.exp(gamma)
            absolute = 216.7 * vapor / (273.15 + temp)
            dew = 243.12 * gamma / (17.62 - gamma)
        output.append({
            "timestamp": sample.timestamp, "vapor_pressure_hpa": vapor,
            "absolute_humidity_g_m3": absolute, "dew_point_c": dew,
        })
    eligible = sum(row["dew_point_c"] is not None for row in output)
    return {
        "max_age_seconds": max_age_seconds, "max_skew_seconds": max_skew_seconds,
        "eligible": eligible, "total": len(samples),
        "eligible_fraction": eligible / len(samples) if samples else None,
        "statistics": {key: stats([row[key] for row in output if row[key] is not None])
                       for key in ("vapor_pressure_hpa", "absolute_humidity_g_m3", "dew_point_c")},
        "rows": output,
    }


def summarize(samples, gap_seconds):
    temperatures = {}
    for sample in samples:
        if sample.temperature is not None:
            temperatures.setdefault(sample.temperature_scale, []).append(sample.temperature)
    gaps = []
    spacings = []
    for sample, following, seconds in intervals(samples):
        spacings.append(seconds)
        if seconds > gap_seconds:
            gaps.append((sample.timestamp, following.timestamp, seconds))
    duration = sum(spacings)
    temperature_reports = report_statistics(samples, "temperature", gap_seconds)
    humidity_reports = report_statistics(samples, "humidity", gap_seconds)
    return {
        "count": len(samples),
        "duration": duration,
        "average_interval": mean(spacings) if spacings else None,
        "temperatures": {scale: stats(values) for scale, values in temperatures.items()},
        "humidity": stats([sample.humidity for sample in samples if sample.humidity is not None]),
        "window_start": samples[0].timestamp if samples else None,
        "window_end": samples[-1].timestamp if samples else None,
        "gap_threshold_seconds": gap_seconds,
        **activity_summary(samples, gap_seconds, duration, "heater"),
        **activity_summary(samples, gap_seconds, duration, "cooler"),
        "cooler_recorded_count": sum(s.cooler_recorded for s in samples),
        "cooler_raw_counts": Counter(s.cooler_raw for s in samples if s.cooler_raw is not None),
        "cooler_conflicts": sum(s.cooler_conflict for s in samples),
        "heater_raw_counts": Counter(s.heater_raw for s in samples if s.heater_raw is not None),
        "heater_conflicts": sum(s.heater_conflict for s in samples),
        "temperature_distinct": temperature_reports["distinct_report_times"],
        "humidity_distinct": humidity_reports["distinct_report_times"],
        "temperature_reports": temperature_reports,
        "humidity_reports": humidity_reports,
        "missing": {field: sum(getattr(s, field) is None for s in samples) for field in FIELDS[1:]},
        "gaps": gaps,
    }


def stats(values):
    return (min(values), max(values), mean(values)) if values else None


def formatted(value, spec=".2f"):
    return format(value, spec) if value is not None else "unavailable"


def print_activity(summary, channel):
    label = channel.capitalize()
    duty = summary[f"{channel}_duty"]
    print(f"Estimated {channel} duty cycle: {duty:.2%}" if duty is not None
          else f"Estimated {channel} duty cycle: unavailable")
    coverage = summary[f"{channel}_coverage"]
    seconds = summary[f"{channel}_known_seconds"]
    fraction = f"{coverage:.2%}" if coverage is not None else "unavailable"
    print(f"Known {channel} coverage: {seconds:g} s ({fraction} of elapsed time)")
    if summary["window_start"]:
        print(f"{label} analysis window (UTC): {summary['window_start'].isoformat()} to "
              f"{summary['window_end'].isoformat()}")
    print(f"{label} intervals use the left observed state until the next nearby collection.")
    print(f"Estimated cumulative ON time (s): {formatted(summary[f'{channel}_on_seconds'], 'g')}")
    transitions = summary[f"{channel}_transitions"]
    print(f"Observed transitions: OFF → ON {transitions['off_to_on']}, ON → OFF {transitions['on_to_off']}")
    for key, name in ((f"{channel}_on_runs", "ON intervals"), (f"{channel}_off_runs", "OFF intervals"),
                      (f"{channel}_cycle_periods", "ON-start cycles")):
        group = summary[key]
        timings = " / ".join(formatted(group[f"{item}_seconds"])
                             for item in ("min", "max", "mean", "median", "stdev"))
        print(f"Completed {name}: {group['count']}. Min / max / mean / median / population SD (s): {timings}")
    print(f"Observed cycles per hour: {formatted(summary[f'{channel}_observed_cph'])}")
    usage = summary[f"{channel}_stage_usage"]
    print(f"{label} stage coverage: {formatted(usage['coverage'], '.2%')} of elapsed time")
    for stage, totals in usage["stages"].items():
        print(f"  {stage}: {formatted(totals['on_seconds'], 'g')} s, "
              f"{formatted(totals['duty'], '.2%')} of known-stage time")
    print(f"Observed changes between active stages: {summary[f'{channel}_stage_change_count']}")
    for change, count in sorted(summary[f"{channel}_stage_changes"].items()):
        print(f"  {change}: {count}")
    if summary[f"{channel}_hourly"]:
        print(f"Hourly {channel} Duty Cycle and Coverage (UTC):")
        for hour in summary[f"{channel}_hourly"]:
            print(f"  {hour['start'].isoformat()} to {hour['end'].isoformat()}: "
                  f"{formatted(hour['duty'], '.2%')} duty, {formatted(hour['coverage'], '.2%')} coverage")
    print(f"Recorded {channel} state conflicts with raw value: {summary[f'{channel}_conflicts']}")
    counts = summary[f"{channel}_raw_counts"]
    print(f"{label} raw value counts:")
    for value, count in sorted(counts.items()):
        print(f"  {value!r}: {count}")
    if not counts:
        print("  No raw values available")


def print_summary(summary, gap_seconds):
    print(f"Samples: {summary['count']}")
    print(f"Measurement duration: {summary['duration']:g} s")
    average = summary["average_interval"]
    print(f"Average sampling interval: {average:.2f} s" if average is not None
          else "Average sampling interval: unavailable")
    for scale, values in sorted(summary["temperatures"].items()):
        print(f"Temperature ({scale}) min / max / mean: " + " / ".join(f"{v:.2f}" for v in values))
    if not summary["temperatures"]:
        print("Temperature min / max / mean: unavailable")
    humidity = summary["humidity"]
    print("Humidity (%RH) min / max / mean: " + (
        " / ".join(f"{v:.2f}" for v in humidity) if humidity else "unavailable"))
    print_activity(summary, "heater")
    if summary["cooler_recorded_count"]:
        print("Cooling statistics")
        print_activity(summary, "cooler")
    else:
        print("Cooling: not recorded")
    print(f"Distinct temperature sensor timestamps: {summary['temperature_distinct']}")
    print(f"Distinct humidity sensor timestamps: {summary['humidity_distinct']}")
    for sensor in ("temperature", "humidity"):
        reports = summary[f"{sensor}_reports"]
        updates = reports["update_interval_seconds"] or {}
        ages = reports["sample_age_seconds"] or {}
        print(f"{sensor.capitalize()} API report interval (s), mean / median / min / max: "
              + " / ".join(formatted(updates.get(key)) for key in ("mean", "median", "min", "max")))
        print("  Sample age (s), median / p95 / max: "
              + " / ".join(formatted(ages.get(key)) for key in ("median", "p95", "max")))
        print(f"  Value changes: {reports['value_changes']}, backwards reports: {reports['backwards_reports']}, "
              f"future reports: {reports['future_reports']}, changed at the same report time: "
              f"{reports['same_report_time_value_changes']}, unchanged value at a new report time: "
              f"{reports['report_updates_with_unchanged_value']}")
    if "psychrometrics" in summary:
        derived = summary["psychrometrics"]
        print(f"Eligible derived observations: {derived['eligible']}/{derived['total']} "
              f"({formatted(derived['eligible_fraction'], '.2%')})")
        for label, values in derived["statistics"].items():
            print(f"  {label} min / max / mean: "
                  + (" / ".join(formatted(value) for value in values) if values else "unavailable"))
    print("Missing or invalid fields:")
    for field, count in summary["missing"].items():
        print(f"  {field}: {count}")
    print(f"Intervals longer than {gap_seconds:g} s: {len(summary['gaps'])}")
    for start, end, seconds in summary["gaps"]:
        print(f"  {start.isoformat()} to {end.isoformat()}: {seconds:g} s")


def plot(samples, gap_seconds, output):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.dates as mdates
    import matplotlib.pyplot as plt

    show_cooling = any(sample.cooler_recorded for sample in samples)
    figure, axes = plt.subplots(4 if show_cooling else 3, 1, sharex=True, figsize=(10, 8.5 if show_cooling else 7))
    temperature, humidity, *activity = axes
    points = []
    if samples:
        points.append((samples[0].timestamp, samples[0]))
    for sample, following, seconds in intervals(samples):
        if seconds > gap_seconds:
            points.append((sample.timestamp + (following.timestamp - sample.timestamp) / 2, None))
        elif seconds > 0:
            for channel, color in (("heater", "#ef9739"), ("cooler", "#3785ba")):
                if getattr(sample, channel) == "ON":
                    for axis in (temperature, humidity):
                        axis.axvspan(sample.timestamp, following.timestamp, color=color, alpha=0.25)
        points.append((following.timestamp, following))

    times = [time for time, _ in points]
    units = {"CELSIUS": "°C", "FAHRENHEIT": "°F"}
    display_scale = next((sample.temperature_scale for sample in reversed(samples)
                          if sample.temperature is not None and sample.temperature_scale in units), None)

    def display_temperature(sample):
        if sample is None or sample.temperature is None or sample.temperature_scale not in units:
            return None
        if sample.temperature_scale == display_scale:
            return sample.temperature
        if display_scale == "FAHRENHEIT":
            return sample.temperature * 9 / 5 + 32
        return (sample.temperature - 32) * 5 / 9

    if display_scale:
        temperature.plot(times, [display_temperature(sample) for _, sample in points], marker=".")
    humidity.plot(times, [sample.humidity if sample else None for _, sample in points],
                  marker=".", color="#19765c")
    states = {"ON": 1, "OFF": 0, None: 2}
    for axis, (channel, color) in zip(activity, (("heater", "#9d401d"), ("cooler", "#245e96"))):
        observed = [sample for sample in samples if channel == "heater" or sample.cooler_recorded]
        axis.plot([sample.timestamp for sample in observed], [states[getattr(sample, channel)] for sample in observed],
                  linestyle="none", marker=".", color=color)
        for sample, following, seconds in intervals(samples):
            state = getattr(sample, channel)
            if state and 0 < seconds <= gap_seconds:
                level = states[state]
                axis.plot([sample.timestamp, following.timestamp], [level, level], color=color)
        axis.set_yticks([0, 1, 2], ["OFF", "ON", "Unknown"])
        axis.set_ylim(-0.4, 2.4)
        axis.set_ylabel(channel.capitalize())
    temperature.set_ylabel(f"Temperature ({units[display_scale]})" if display_scale else "Temperature")
    humidity.set_ylabel("Humidity (%RH)")
    axes[-1].set_xlabel("Collection time (UTC)")
    locator = mdates.AutoDateLocator(tz=UTC)
    axes[-1].xaxis.set_major_locator(locator)
    axes[-1].xaxis.set_major_formatter(mdates.ConciseDateFormatter(locator, tz=UTC))
    for axis in axes:
        axis.grid(alpha=0.25)
    figure.suptitle("Thermostat measurements")
    figure.tight_layout()
    try:
        figure.savefig(output, dpi=150)
    finally:
        plt.close(figure)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("csv_file", type=Path)
    parser.add_argument("--output", type=Path, default=Path("thermostat_plot.png"))
    parser.add_argument("--gap-minutes", type=float, default=2,
                        help="Report gaps longer than this threshold (default: 2 minutes)")
    parser.add_argument("--json-output", type=Path, help="Write the analysis summary to a JSON file")
    parser.add_argument("--psychrometrics", action="store_true", help="Calculate strict humidity-derived metrics")
    parser.add_argument("--max-sample-age-minutes", type=float, default=10)
    parser.add_argument("--max-report-skew-minutes", type=float, default=5)
    args = parser.parse_args()
    gap_seconds = args.gap_minutes * 60
    if not math.isfinite(gap_seconds) or gap_seconds <= 0:
        parser.error("--gap-minutes must be positive and finite")
    if args.output.suffix.lower() != ".png":
        parser.error("--output must have a .png extension")
    if args.json_output and args.json_output.suffix.lower() != ".json":
        parser.error("--json-output must have a .json extension")
    if any(not math.isfinite(value * 60) or value < 0
           for value in (args.max_sample_age_minutes, args.max_report_skew_minutes)):
        parser.error("Report age and skew thresholds must be finite and nonnegative")
    try:
        outputs = [path for path in (args.output, args.json_output) if path is not None]
        for output in outputs:
            if output.resolve() == args.csv_file.resolve() or output.exists() and output.samefile(args.csv_file):
                raise ValueError("An output path points to the input CSV")
        samples = load_csv(args.csv_file)
        if not samples:
            raise ValueError("CSV contains no measurements")
        summary = summarize(samples, gap_seconds)
        if args.psychrometrics:
            summary["psychrometrics"] = psychrometrics(
                samples, args.max_sample_age_minutes * 60, args.max_report_skew_minutes * 60,
            )
        plot(samples, gap_seconds, args.output)
        if args.json_output:
            args.json_output.write_text(json.dumps(summary, indent=2, default=datetime.isoformat) + "\n",
                                        encoding="utf-8")
    except (ValueError, OSError, csv.Error) as error:
        parser.exit(1, f"Analysis failed: {error}\n")
    print_summary(summary, gap_seconds)


if __name__ == "__main__":
    main()
