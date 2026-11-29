"""Validate the read-only documents against a local public schema."""

import argparse
import hashlib
import json
from pathlib import Path

import graphql
from graphql import GraphQLSyntaxError, build_schema, parse, validate, validate_schema
from graphql.language import OperationType
from graphql.language.ast import OperationDefinitionNode

SCHEMA_COMMIT = "422ceff00aae1a219bd4c8e172e4d86436184a11"
SCHEMA_SHA256 = "d9675a599d32504fe062ae42d30bf351fcdbc38ba6569d4b5e97faae30df36d0"
EXPECTED_FILES = {
    "00-read-environment-baseline.graphql",
    "01-read-environment-metadata.graphql",
    "02-read-environment-setpoints.graphql",
    "03-read-environment-hvac.graphql",
    "04-read-environment-configuration.graphql",
    "10-list-thermostat-candidates.graphql",
    "11-endpoints-signature-only.graphql",
    "12-discover-thermostats.graphql",
    "13-read-environment-hvac.graphql",
}


def check_document(path, schema):
    try:
        document = parse(path.read_text(encoding="utf-8"))
    except (GraphQLSyntaxError, UnicodeError, OSError) as error:
        return {"file": path.name, "query_only": False, "errors": [str(error)]}
    operations = [item for item in document.definitions if isinstance(item, OperationDefinitionNode)]
    query_only = bool(operations) and all(item.operation == OperationType.QUERY for item in operations)
    errors = [error.message for error in validate(schema, document)]
    if not query_only:
        errors.append("Each file must contain at least one operation, and all operations must be queries")
    return {"file": path.name, "query_only": query_only, "errors": errors}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("schema", type=Path)
    args = parser.parse_args()
    try:
        source = args.schema.read_bytes()
    except OSError as error:
        parser.exit(2, f"Cannot read schema: {error}\n")

    actual_hash = hashlib.sha256(source).hexdigest()
    report = {
        "mode": "offline_static_validation_only",
        "schema_commit": SCHEMA_COMMIT,
        "schema_sha256": actual_hash,
        "expected_schema_sha256": SCHEMA_SHA256,
        "schema_hash_matches_expected": actual_hash == SCHEMA_SHA256,
        "graphql_core_version": graphql.__version__,
    }
    if actual_hash != SCHEMA_SHA256:
        report["status"] = "rejected_schema_hash_mismatch"
        print(json.dumps(report, indent=2))
        return 2

    schema = build_schema(source.decode("utf-8"))
    schema_errors = [error.message for error in validate_schema(schema)]
    directory = Path(__file__).resolve().parent
    files = {path.name for path in directory.glob("*.graphql") if path.is_file()}
    missing = sorted(EXPECTED_FILES - files)
    unexpected = sorted(files - EXPECTED_FILES)
    queries = [] if schema_errors else [check_document(directory / name, schema) for name in sorted(files)]
    failed = bool(schema_errors or missing or unexpected or any(query["errors"] for query in queries))
    report.update(
        status="failed" if failed else "passed",
        schema_errors=schema_errors,
        missing_files=missing,
        unexpected_files=unexpected,
        queries=queries,
        limitations=[
            "No Alexa account, HTTP request to Alexa, or device access was used.",
            "Validation does not verify the live schema, authorization, filtering, pagination, freshness, or values.",
            "The SDL does not establish custom scalar serialization or server resolver behavior.",
        ],
    )
    print(json.dumps(report, indent=2))
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
