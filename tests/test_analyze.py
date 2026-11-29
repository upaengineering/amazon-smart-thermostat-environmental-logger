import json
import subprocess
import sys
import tempfile
import unittest
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

from matplotlib.figure import Figure

from analyze import Sample, load_csv, plot, psychrometrics, summarize, timestamp
from heater_analysis import heater_state

ROOT = Path(__file__).resolve().parents[1]
EXAMPLE = ROOT / "examples" / "sample_data.csv"


class AnalyzeTests(unittest.TestCase):
    def test_summary_from_synthetic_csv(self):
        summary = summarize(load_csv(EXAMPLE), 600)
        self.assertEqual(summary["count"], 11)
        self.assertEqual(summary["duration"], 3900)
        self.assertEqual(summary["average_interval"], 390)
        self.assertEqual(summary["temperatures"]["CELSIUS"][:2], (19.1, 20.3))
        self.assertEqual(summary["humidity"][:2], (34.0, 44.0))
        self.assertAlmostEqual(summary["humidity"][2], 38.65)
        self.assertEqual(summary["heater_duty"], 0.625)
        self.assertEqual(summary["heater_known_seconds"], 2400)
        self.assertAlmostEqual(summary["heater_coverage"], 2400 / 3900)
        self.assertEqual(summary["heater_raw_counts"], {})
        self.assertIsNone(summary["cooler_duty"])
        self.assertIsNone(summary["cooler_coverage"])
        self.assertEqual(summary["temperature_distinct"], 10)
        self.assertEqual(summary["humidity_distinct"], 9)
        self.assertEqual(summary["missing"]["heater"], 1)
        self.assertEqual(summary["missing"]["humidity"], 1)
        self.assertEqual([gap[2] for gap in summary["gaps"]], [1200])

    def test_timestamps_and_incomplete_data(self):
        self.assertEqual(timestamp("2025-01-01T12:00:00+01:00"), timestamp("2025-01-01T11:00:00Z"))
        for value in ("2025-02-30T12:00:00Z", "2025-01-01T11:00:00", "2025-01-01T00:00:00+01:99"):
            self.assertIsNone(timestamp(value))
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "mixed.csv"
            header = EXAMPLE.read_text().splitlines()[0]
            path.write_text(header + "\n2025-01-01T12:05:00Z,68,F,110,unknown,bad,\n"
                            "2025-01-01T12:00:00Z,20,C,40,,2025-01-01T11:00:00Z,\n")
            summary = summarize(load_csv(path), 600)
            self.assertEqual(summary["temperatures"], {"CELSIUS": (20, 20, 20), "FAHRENHEIT": (68, 68, 68)})
            self.assertEqual(summary["missing"]["humidity"], 1)
            self.assertIsNone(summary["heater_duty"])
            path.write_text(header + "\nbad,68,F,40,ON,,\n")
            with self.assertRaisesRegex(ValueError, "line 2"):
                load_csv(path)

    def test_cooling_keeps_separate_duty_and_excludes_gaps_unknown_and_legacy_rows(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "cooling.csv"
            report = Path(folder) / "cooling.json"
            output = Path(folder) / "cooling.png"
            header = EXAMPLE.read_text().splitlines()[0] + ",heater_raw,cooler,cooler_raw"
            path.write_text(header + "\n"
                            "2025-01-01T12:00:00Z,,,,OFF,,,OFF,,\n"
                            "2025-01-01T12:01:00Z,,,,ON,,,STAGE_1,ON,STAGE_1\n"
                            "2025-01-01T12:02:00Z,,,,OFF,,,OFF,ON,STAGE_2\n"
                            "2025-01-01T12:03:00Z,,,,OFF,,,OFF,,UNKNOWN\n"
                            "2025-01-01T12:04:00Z,,,,OFF,,,OFF,OFF,OFF\n"
                            "2025-01-01T12:05:00Z,,,,,,,,ON,STAGE_3\n"
                            "2025-01-01T12:10:00Z,,,,,,,,OFF,OFF\n"
                            "2025-01-01T12:11:00Z,,,,,,,,OFF,OFF\n")
            result = subprocess.run([sys.executable, str(ROOT / "analyze.py"), str(path),
                                     "--output", str(output), "--json-output", str(report)],
                                    check=True, capture_output=True, text=True)
            summary = json.loads(report.read_text())
            self.assertEqual(summary["heater_duty"], 1 / 5)
            self.assertEqual(summary["cooler_duty"], 1 / 2)
            self.assertEqual(summary["cooler_coverage"], 4 / 11)
            self.assertEqual(summary["cooler_stage_changes"], {"STAGE_1_to_STAGE_2": 1})
            self.assertEqual(summary["cooler_raw_counts"]["UNKNOWN"], 1)
            self.assertIn("Cooling statistics", result.stdout)
            self.assertTrue(output.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"))

    def test_cli_generates_png_and_report(self):
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "plot.png"
            result = subprocess.run(
                [sys.executable, str(ROOT / "analyze.py"), str(EXAMPLE), "--gap-minutes", "10", "--output", str(output)],
                check=True, capture_output=True, text=True,
            )
            self.assertTrue(output.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"))
            self.assertIn("Estimated heater duty cycle: 62.50%", result.stdout)
            self.assertIn("Intervals longer than 600 s: 1", result.stdout)
            self.assertIn("Known heater coverage: 2400 s (61.54% of elapsed time)", result.stdout)

    def test_plot_temperature_units_and_missing_values(self):
        base = timestamp("2025-01-01T12:00:00Z")
        celsius, fahrenheit = "CELSIUS", "FAHRENHEIT"
        for name, readings, label, values in [
            ("Celsius", [(0, -2, celsius), (1, 19, celsius)], "Temperature (°C)", [-2, 19]),
            ("Fahrenheit", [(0, 28, fahrenheit), (1, 68, fahrenheit)], "Temperature (°F)", [28, 68]),
            ("equivalent mixed readings", [(0, 20, celsius), (1, 68, fahrenheit),
                                           (2, 20, celsius), (3, 68, fahrenheit)],
             "Temperature (°F)", [68, 68, 68, 68]),
            ("mixed with missing points and an acquisition gap",
             [(0, 68, fahrenheit), (1, None, None), (2, 20, celsius),
              (10, 21, celsius), (11, None, fahrenheit)], "Temperature (°C)", [20, None, 20, None, 21, None]),
            ("no valid temperatures", [(0, None, None), (1, None, fahrenheit)], "Temperature", None),
        ]:
            with self.subTest(name=name), patch.object(Figure, "savefig", autospec=True) as save:
                samples = [Sample(base + timedelta(minutes=minute), value, unit, None, None, None, None)
                           for minute, value, unit in readings]
                plot(samples, 120, "unused.png")
                save.assert_called_once()
                axis = save.call_args.args[0].axes[0]
                self.assertEqual(axis.get_ylabel(), label)
                self.assertEqual(len(axis.lines), 0 if values is None else 1)
                if values is not None:
                    self.assertEqual(axis.lines[0].get_ydata().tolist(), values)
                self.assertEqual([(sample.temperature, sample.temperature_scale) for sample in samples],
                                 [(value, unit) for _, value, unit in readings])

    def test_reads_protected_raw_csv_values_and_numeric_temperatures(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "protected.csv"
            path.write_text(EXAMPLE.read_text().splitlines()[0] + ",heater_raw,cooler,cooler_raw\n"
                            "2025-01-01T12:00:00Z,-12.5,CELSIUS,40,,,,\"'=SUM(\"\"1\"\",2)\n\",,\"'　＠SUM(1)\"\n",
                            encoding="utf-8")
            [sample] = load_csv(path)
            self.assertEqual(sample.temperature, -12.5)
            self.assertIsNone(sample.heater)
            self.assertIsNone(sample.cooler)
            self.assertEqual(sample.heater_raw, "'=SUM(\"1\",2)\n")
            self.assertEqual(sample.cooler_raw, "'　＠SUM(1)")

    def test_raw_counts_and_default_gap_threshold(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "raw.csv"
            output = Path(folder) / "plot.png"
            header = EXAMPLE.read_text().splitlines()[0]
            path.write_text(
                header + ",heater_raw\n"
                "2025-01-01T12:00:00Z,,,,OFF,,,OFF\n"
                "2025-01-01T12:02:00Z,,,,,,,SYNTHETIC_STAGE\n"
                "2025-01-01T12:03:00Z,,,,,,,SYNTHETIC_STAGE\n"
                "2025-01-01T12:05:01Z,,,,OFF,,,OFF\n"
                "2025-01-01T12:06:01Z,,,,,,,\n"
            )
            result = subprocess.run(
                [sys.executable, str(ROOT / "analyze.py"), str(path), "--output", str(output)],
                check=True, capture_output=True, text=True,
            )
            self.assertIn("Intervals longer than 120 s: 1", result.stdout)
            self.assertIn("Known heater coverage: 180 s (49.86% of elapsed time)", result.stdout)
            self.assertIn("Estimated heater duty cycle: 0.00%", result.stdout)
            self.assertIn("'SYNTHETIC_STAGE': 2", result.stdout)
            self.assertIn("'OFF': 2", result.stdout)

    def test_raw_stage_takes_priority_over_recorded_state(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "synthetic.csv"
            header = EXAMPLE.read_text().splitlines()[0]
            path.write_text(header + ",heater_raw\n"
                            "2025-01-01T12:00:00Z,,,,,,,STAGE_1\n"
                            "2025-01-01T12:01:00Z,,,,OFF,,,STAGE_2\n"
                            "2025-01-01T12:02:00Z,,,,,,,STAGE_3\n"
                            "2025-01-01T12:03:00Z,,,,ON,,,OFF\n"
                            "2025-01-01T12:04:00Z,,,,OFF,,,UNKNOWN\n"
                            "2025-01-01T12:05:00Z,,,,OFF,,,SYNTHETIC\n"
                            "2025-01-01T12:06:00Z,,,,ON,,,\n"
                            "2025-01-01T12:07:00Z,,,,,,,\n")
            original = path.read_bytes()
            parsed = load_csv(path)
            self.assertEqual([sample.heater for sample in parsed], [
                "ON", "ON", "ON", "OFF", None, None, "ON", None,
            ])
            self.assertEqual(summarize(parsed, 120)["heater_conflicts"], 4)
            self.assertEqual(path.read_bytes(), original)

    def test_periodic_heating_ignores_partial_runs_and_counts_stage_changes_separately(self):
        start = timestamp("2025-01-01T00:50:00Z")
        codes = (["STAGE_1"] * 3 + ["OFF"] * 10 + ["STAGE_1"] * 2 + ["STAGE_2"] * 2 + ["STAGE_3"]
                 + ["OFF"] * 10 + ["STAGE_1"] * 5 + ["OFF"] * 10 + ["STAGE_1"] * 5)
        samples = [Sample(start + timedelta(minutes=index), None, None, None, heater_state(code, None),
                          None, None, code) for index, code in enumerate(codes)]
        summary = summarize(samples, 120)
        self.assertEqual(summary["heater_transitions"], {"off_to_on": 3, "on_to_off": 3})
        self.assertEqual(summary["heater_on_runs"], {
            "count": 2, "min_seconds": 300, "mean_seconds": 300, "max_seconds": 300,
            "median_seconds": 300, "stdev_seconds": 0,
        })
        self.assertEqual(summary["heater_off_runs"]["count"], 3)
        self.assertEqual(summary["heater_off_runs"]["mean_seconds"], 600)
        self.assertEqual(summary["heater_cycle_periods"]["count"], 2)
        self.assertEqual(summary["heater_cycle_periods"]["mean_seconds"], 900)
        self.assertEqual(summary["heater_observed_cph"], 4)
        self.assertEqual(summary["heater_on_seconds"], 1020)
        self.assertEqual(summary["heater_known_seconds"], 2820)
        self.assertAlmostEqual(summary["heater_duty"], 17 / 47)
        hours = summary["heater_hourly"]
        self.assertEqual([item["on_seconds"] for item in hours], [180, 840])
        self.assertEqual([item["elapsed_seconds"] for item in hours], [600, 2220])
        self.assertTrue(all(item["coverage"] == 1 for item in hours))
        self.assertEqual(summary["heater_stage_changes"], {"STAGE_1_to_STAGE_2": 1, "STAGE_2_to_STAGE_3": 1})
        stage = summary["heater_stage_usage"]
        self.assertEqual(stage["stages"]["STAGE_1"]["on_seconds"], 840)
        self.assertEqual(stage["stages"]["STAGE_2"]["on_seconds"], 120)
        self.assertAlmostEqual(stage["stages"]["STAGE_3"]["duty"], 1 / 47)

    def test_unknown_state_and_gaps_break_cycle_detection(self):
        start = timestamp("2025-01-01T00:00:00Z")
        codes = ["OFF", "STAGE_1", "UNKNOWN", "STAGE_1", "OFF", "STAGE_1", "OFF", "STAGE_2", "STAGE_3", "OFF"]
        samples = [Sample(start + timedelta(minutes=minute), None, None, None, heater_state(code, None),
                          None, None, code) for minute, code in zip([0, 1, 2, 3, 4, 5, 10, 11, 12, 13], codes)]
        summary = summarize(samples, 120)
        self.assertEqual(summary["heater_transitions"], {"off_to_on": 3, "on_to_off": 2})
        self.assertEqual(summary["heater_on_runs"]["count"], 1)
        self.assertEqual(summary["heater_on_runs"]["mean_seconds"], 120)
        self.assertEqual(summary["heater_off_runs"]["count"], 1)
        self.assertEqual(summary["heater_cycle_periods"]["count"], 0)
        self.assertEqual(summary["heater_stage_change_count"], 1)
        self.assertEqual(summary["heater_known_seconds"], 420)
        self.assertAlmostEqual(summary["heater_hourly"][0]["coverage"], 7 / 13)

    def test_report_updates_distinguish_freshness_from_value_changes(self):
        start = timestamp("2025-01-01T00:00:00Z")
        samples = [
            Sample(start + timedelta(seconds=i * 60), temp, "CELSIUS", 50, "OFF",
                   start + timedelta(seconds=reported), start - timedelta(minutes=12))
            for i, (temp, reported) in enumerate([(20, -120), (20, 0), (21, 0), (21, -60), (21, 300), (21, 290)])
        ]
        summary = summarize(samples, 120)
        temp = summary["temperature_reports"]
        self.assertEqual(temp["distinct_report_times"], 5)
        self.assertEqual(temp["update_interval_seconds"], {"mean": 120, "median": 120, "min": 120, "max": 120})
        self.assertEqual(temp["same_report_time_value_changes"], 1)
        self.assertEqual(temp["report_updates_with_unchanged_value"], 1)
        self.assertEqual(temp["value_changes"], 1)
        self.assertEqual(temp["future_reports"], 1)
        self.assertEqual(temp["backwards_reports"], 2)
        self.assertEqual(temp["sample_age_seconds"]["median"], 120)
        self.assertAlmostEqual(temp["sample_age_seconds"]["p95"], 216)
        self.assertEqual(temp["sample_age_seconds"]["max"], 240)
        self.assertEqual(summary["humidity_reports"]["distinct_report_times"], 1)
        self.assertIsNone(summary["humidity_reports"]["update_interval_seconds"])

    def test_psychrometrics_excludes_stale_skewed_and_future_reports(self):
        start = timestamp("2025-01-01T00:12:00Z")
        offsets = [(0, 0), (0, -660), (0, -360), (30, 30), (-300, -600), (0, 0)]
        samples = [Sample(start, 68, "FAHRENHEIT", 0 if i == 5 else 50, "OFF",
                          start + timedelta(seconds=a), start + timedelta(seconds=b))
                   for i, (a, b) in enumerate(offsets)]
        strict = psychrometrics(samples, 600, 300)
        self.assertEqual(strict["eligible"], 2)
        self.assertAlmostEqual(strict["eligible_fraction"], 1 / 3)
        self.assertAlmostEqual(strict["rows"][0]["vapor_pressure_hpa"], 11.66, places=2)
        self.assertAlmostEqual(strict["rows"][0]["absolute_humidity_g_m3"], 8.62, places=2)
        self.assertAlmostEqual(strict["rows"][0]["dew_point_c"], 9.26, places=2)
        self.assertTrue(all(strict["rows"][i]["dew_point_c"] is None for i in (1, 2, 3, 5)))
        self.assertEqual(psychrometrics(samples, 660, 660)["eligible"], 4)

    def test_json_cli_records_optional_quality_controlled_derivations(self):
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "plot.png"
            result = Path(folder) / "summary.json"
            completed = subprocess.run(
                [sys.executable, str(ROOT / "analyze.py"), str(EXAMPLE), "--gap-minutes", "10",
                 "--output", str(output), "--json-output", str(result), "--psychrometrics",
                 "--max-sample-age-minutes", "10", "--max-report-skew-minutes", "5"],
                check=True, capture_output=True, text=True,
            )
            summary = json.loads(result.read_text())
            self.assertEqual(len(summary["psychrometrics"]["rows"]), summary["count"])
            self.assertIn("Eligible derived observations:", completed.stdout)
            self.assertIn("heater_hourly", summary)
