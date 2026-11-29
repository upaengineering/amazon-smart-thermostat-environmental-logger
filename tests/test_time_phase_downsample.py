"""Offline comparison tests with synthetic thermostat observations."""

import csv
import json
import tempfile
import unittest
from datetime import timedelta
from pathlib import Path

from analyze import FIELDS
from time_phase_downsample import compare, iso, load_source, parse_time, run, select_grid

ORIGIN = parse_time("2026-01-01T00:00:00Z")
RAW_FIELDS = (*FIELDS, "heater_raw")


def at(seconds):
    return ORIGIN + timedelta(seconds=seconds)


def observations(seconds, heater=None):
    return [{
        "timestamp": iso(at(second)),
        "temperature": str(20 + index % 3),
        "temperature_scale": "CELSIUS",
        "humidity": str(40 + index // 4),
        "heater": "OFF",
        "temperature_sample": iso(at(second)),
        "humidity_sample": iso(at(seconds[index // 4 * 4])),
        "heater_raw": heater[index] if heater is not None else "OFF",
    } for index, second in enumerate(seconds)]


def write_csv(path, fields, rows):
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)


class DownsampleTests(unittest.TestCase):
    def test_causal_grid_includes_exact_tolerance_and_keeps_source_timestamp(self):
        times = [at(s) for s in [0, 210, 301, 601]]
        result = list(select_grid(times, 300, 0, 90, ORIGIN))
        self.assertEqual(result, [(at(0), 0, 0), (at(300), 1, 90), (at(600), None, 299)])
        self.assertEqual(parse_time("2026-01-01T01:00:00+01:00"), ORIGIN)
        with self.assertRaisesRegex(ValueError, "UTC offset"):
            parse_time("2026-01-01T01:00:00")

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "source.csv")
            output = path.with_name("comparison")
            write_csv(path, RAW_FIELDS, observations([0, 210, 301, 601]))
            run(path, output, 90, (5, 10))
            with (output / "sample_5min_phase_000s.csv").open(newline="") as handle:
                first, selected, missing = list(csv.DictReader(handle))
            self.assertEqual(selected["timestamp"], iso(at(210)))
            self.assertEqual(selected["analysis_target_time"], iso(at(300)))
            self.assertEqual(missing["timestamp"], "")
            self.assertEqual(missing["heater_raw"], "")
            self.assertEqual(missing["analysis_target_time"], iso(at(600)))
            self.assertEqual(missing["analysis_selection"], "missing")

    def test_counts_and_retention_across_all_fifteen_phases(self):
        seconds = list(range(0, 1801, 60))
        rows = observations(seconds)
        rows[1]["temperature_sample"] = iso(at(600))  # Future at collection, despite becoming old later.
        rows[3]["temperature_sample"] = rows[2]["temperature_sample"]  # Change at the same report time.
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "source.csv")
            output = path.with_name("comparison")
            write_csv(path, RAW_FIELDS, rows)
            run(path, output, 90, (5, 10))
            result = json.loads((output / "analysis_manifest.json").read_text())
        self.assertEqual(result["source_window"], [iso(at(0)), iso(at(1800))])
        self.assertEqual([item["phase_seconds"] for item in result["outputs"][:5]], list(range(0, 300, 60)))
        self.assertEqual([item["phase_seconds"] for item in result["outputs"][5:]], list(range(0, 600, 60)))
        self.assertEqual(result["reference"]["samples"], 31)
        self.assertEqual(result["reference"]["temperature_report_times"], 29)
        self.assertEqual(result["reference"]["temperature_value_changes"], 30)
        self.assertEqual(result["reference"]["humidity_report_times"], 8)
        self.assertEqual(result["reference"]["humidity_value_changes"], 7)
        five = result["outputs"][0]["metrics"]
        self.assertEqual(five["samples"], 7)
        self.assertEqual(five["missing"], 0)
        self.assertAlmostEqual(five["temperature_report_times_retention"], 7 / 29)
        self.assertAlmostEqual(five["temperature_value_changes_retention"], 6 / 30)
        self.assertAlmostEqual(five["humidity_report_times_retention"], 7 / 8)
        self.assertAlmostEqual(five["humidity_value_changes_retention"], 6 / 7)
        self.assertEqual(five["heater_coverage"], 1)
        self.assertEqual(result["phase_summary"]["5"]["samples"], {
            "min": 6, "max": 7, "mean": 6.2, "defined_phases": 5,
        })
        self.assertEqual(result["phase_summary"]["10"]["samples"], {
            "min": 3, "max": 4, "mean": 3.1, "defined_phases": 10,
        })

    def test_time_weighted_duty_compares_the_same_observed_time(self):
        seconds = [0, 70, 130, 190, 240, 300, 360, 420, 480, 540, 600]
        states = ["OFF", "STAGE_1", "STAGE_2", "OFF", "OFF", "STAGE_3", "OFF",
                  "UNKNOWN", "STAGE_1", "OFF", "OFF"]
        rows = observations(seconds, states)
        phases = list(compare(RAW_FIELDS, list(map(at, seconds)), rows, 90, (5,), ORIGIN))
        reference, _, _, _, first_phase = phases[0]
        self.assertEqual(reference["heater_raw_transitions"], 8)  # Includes explicitly observed UNKNOWN.
        self.assertEqual(reference["heater_covered_seconds"], 480)
        self.assertAlmostEqual(reference["heater_duty"], 240 / 480)
        self.assertEqual(first_phase["heater_covered_seconds"], 480)
        self.assertAlmostEqual(first_phase["heater_duty"], 180 / 480)
        self.assertAlmostEqual(first_phase["heater_reference_duty_on_common_time"], 240 / 480)
        self.assertAlmostEqual(first_phase["heater_duty_error"], -60 / 480)

        shifted = phases[1][-1]
        # The 60s target uses the 0s observation; 360s uses the 360s observation.
        self.assertEqual(shifted["heater_covered_seconds"], 300)
        self.assertEqual(shifted["heater_duty"], 0)
        self.assertAlmostEqual(shifted["heater_reference_duty_on_common_time"], 180 / 300)
        self.assertAlmostEqual(shifted["heater_coverage"], 0.5)

    def test_never_bridges_gaps_or_missing_values(self):
        seconds = [0, 60, 120, 300, 360, 420, 480, 540, 600]
        rows = observations(seconds, ["OFF", "OFF", "OFF", "STAGE_1", "STAGE_1", "",
                                      "STAGE_1", "OFF", "OFF"])
        rows[5]["heater"] = ""
        rows[4]["temperature"] = ""
        reference, _, _, _, phase = next(compare(RAW_FIELDS, list(map(at, seconds)), rows, 90, (5,), ORIGIN))
        self.assertEqual(reference["missing"], 2)
        self.assertEqual(reference["heater_raw_transitions"], 1)
        self.assertEqual(reference["heater_covered_seconds"], 300)
        self.assertEqual(phase["samples"], 3)
        self.assertEqual(phase["temperature_value_changes"], 0)
        self.assertEqual(phase["heater_raw_transitions"], 0)
        self.assertEqual(phase["heater_covered_seconds"], 180)
        self.assertEqual(phase["heater_coverage"], 0.3)
        self.assertEqual(phase["heater_reference_duty_on_common_time"], 2 / 3)

    def test_preserves_legacy_layout_and_rejects_duplicate_headers(self):
        rows = observations([0, 60, 300, 600])
        rows[1]["heater"] = "ON"
        rows.insert(1, {**rows[0], "heater": "ON"})
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "source.csv")
            output = path.with_name("comparison")
            write_csv(path, FIELDS, rows)
            fields, _, parsed_rows = load_source(path)
            self.assertEqual(fields, list(FIELDS))
            self.assertEqual(parsed_rows[0]["heater"], "ON")
            run(path, output, 90, (5, 10))
            result = json.loads((output / "analysis_manifest.json").read_text())
            self.assertFalse(result["heater_raw_available"])
            self.assertEqual(result["reference"]["heater_duty"], 1)
            self.assertIsNone(result["reference"]["heater_raw_transitions"])
            self.assertIsNone(result["phase_summary"]["5"]["heater_raw_transitions"]["mean"])
            with (output / "sample_5min_phase_000s.csv").open(newline="") as handle:
                self.assertNotIn("heater_raw", csv.DictReader(handle).fieldnames)

            write_csv(path, (*FIELDS, "temperature"), rows)
            with self.assertRaisesRegex(ValueError, "duplicate column names"):
                load_source(path)

    def test_matches_heating_boundaries_and_tracks_active_stages(self):
        seconds = list(range(0, 1801, 60))
        states = (["OFF"] * 5 + ["STAGE_1"] * 2 + ["STAGE_2"] * 2 + ["STAGE_3"]
                  + ["OFF"] * 10 + ["STAGE_1"] * 5 + ["OFF"] * 6)
        rows = observations(seconds, states)
        reference, _, _, _, phase = next(compare(RAW_FIELDS, list(map(at, seconds)), rows, 90, (5, 10), ORIGIN))
        self.assertEqual(reference["heater_raw_transitions"], 6)
        self.assertEqual(reference["heater_transitions"], 4)
        self.assertEqual(reference["heater_stage_changes"], 2)
        self.assertEqual(reference["heater_stage_2_on_seconds"], 120)
        self.assertAlmostEqual(reference["heater_stage_3_duty"], 60 / 1800)
        self.assertEqual(phase["heater_transitions_detected"], 4)
        self.assertEqual(phase["heater_transition_retention"], 1)
        self.assertEqual(phase["heater_on_intervals_detected"], 2)
        self.assertEqual(phase["heater_on_interval_detection_rate"], 1)
        self.assertEqual(phase["heater_off_intervals_detected"], 1)
        self.assertEqual(phase["heater_off_interval_detection_rate"], 1)
        self.assertEqual(phase["heater_stage_changes"], 0)
        self.assertEqual(phase["heater_stage_2_on_seconds"], 0)

        ten = next(compare(RAW_FIELDS, list(map(at, seconds)), rows, 90, (10,), ORIGIN))[-1]
        self.assertEqual(ten["heater_transitions"], 2)
        self.assertEqual(ten["heater_transition_retention"], 0.5)
        self.assertEqual(ten["heater_on_interval_detection_rate"], 0.5)

    def test_detects_mixed_intervals_and_selects_an_inclusive_source_window(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "source.csv")
            rows = observations([0, 60, 120, 420, 500, 560, 620])
            write_csv(path, RAW_FIELDS, rows)
            output = path.with_name("comparison")
            warnings = run(path, output, 90, (5,))
            self.assertIn("Suspected mixed one- and five-minute acquisition", warnings[0])
            self.assertIn("2 acquisition interval(s) outside 45–75 s", warnings[1])
            selected = path.with_name("selected")
            self.assertEqual(run(path, selected, 90, (5,), start=at(500), end=at(620)), [])
            report = json.loads((selected / "analysis_manifest.json").read_text())
            self.assertEqual(report["source_window"], [iso(at(500)), iso(at(620))])
            self.assertEqual(report["reference"]["samples"], 3)
            self.assertEqual(report["cadence"]["near_one_minute"], 2)

    def test_retains_cooling_columns_when_thinning_current_csv(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "source.csv")
            fields = (*RAW_FIELDS, "cooler", "cooler_raw")
            rows = observations(list(range(0, 601, 60)))
            rows[0].update(cooler="ON", cooler_raw="STAGE_2")
            rows[5].update(cooler="", cooler_raw="UNKNOWN")
            write_csv(path, fields, rows)
            output = path.with_name("comparison")
            run(path, output, 90, (5, 10))
            with (output / "sample_5min_phase_000s.csv").open(newline="") as handle:
                reader = csv.DictReader(handle)
                self.assertEqual(reader.fieldnames[:10], list(fields))
                first, second, third = list(reader)
                self.assertEqual((first["cooler"], first["cooler_raw"]), ("ON", "STAGE_2"))
                self.assertEqual((second["cooler"], second["cooler_raw"]), ("", "UNKNOWN"))
                self.assertEqual(third["cooler_raw"], "")
