from __future__ import annotations

import base64
import json
import mimetypes
import os
import re
from datetime import datetime
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse


ROOT = Path(__file__).resolve().parent
WEB_DIR = ROOT / "web"
CONTENT_DIR = ROOT / "content"
REPORT_JSON = CONTENT_DIR / "report.json"
REPORTS_INDEX = CONTENT_DIR / "reports.json"
REPORTS_DIR = CONTENT_DIR / "reports"
REPORT_TEMPLATE = REPORTS_DIR / "new_report_template.json"
REPORT_ASSETS_DIR = ROOT / "assets"
UPLOAD_DIR = REPORT_ASSETS_DIR / "uploaded"
REPO_ROOT = ROOT.parent.parent
REPO_ASSETS_DIR = REPO_ROOT / "assets"
HOST = "127.0.0.1"
PORT = int(os.environ.get("REPORT_PORT", "8765"))
TEXT_MIME_OVERRIDES = {
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".yaml": "text/yaml; charset=utf-8",
    ".yml": "text/yaml; charset=utf-8",
}


def normalize_report_id(value: str | None) -> str:
    report_id = re.sub(r"[^A-Za-z0-9_-]+", "_", str(value or "").strip())
    return report_id.strip("_") or "report"


def json_response(handler: SimpleHTTPRequestHandler, status: int, payload: dict) -> None:
    body = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Content-Length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def sanitize_filename(name: str) -> str:
    base = Path(name or "upload.bin").name
    base = re.sub(r"[^A-Za-z0-9._-]+", "_", base)
    return base or "upload.bin"


def parse_data_url(data_url: str) -> tuple[bytes, str | None]:
    if not data_url.startswith("data:") or ";base64," not in data_url:
        raise ValueError("Expected a base64 data URL.")
    header, encoded = data_url.split(",", 1)
    mime = header[5:].split(";")[0] or None
    return base64.b64decode(encoded), mime


def guess_content_type(file_path: Path) -> str:
    suffix = file_path.suffix.lower()
    if suffix in TEXT_MIME_OVERRIDES:
        return TEXT_MIME_OVERRIDES[suffix]

    mime, _ = mimetypes.guess_type(str(file_path))
    if mime and (
        mime.startswith("text/")
        or mime in {"application/javascript", "application/json", "application/xml", "image/svg+xml"}
    ):
        return f"{mime}; charset=utf-8"
    return mime or "application/octet-stream"


def content_file(relative_path: str) -> Path:
    if not relative_path:
        raise ValueError("Report entry is missing a file path.")
    candidate = (CONTENT_DIR / relative_path).resolve()
    try:
        candidate.relative_to(CONTENT_DIR.resolve())
    except ValueError as exc:
        raise ValueError("Report file must stay inside the content directory.") from exc
    return candidate


def fallback_reports_index() -> dict:
    entry = {
        "id": "default_report",
        "title": "默认汇报",
        "subtitle": "",
        "file": "report.json",
    }

    if REPORT_JSON.exists():
        try:
            payload = json.loads(REPORT_JSON.read_text(encoding="utf-8"))
            meta = payload.get("meta") if isinstance(payload, dict) else {}
            if isinstance(meta, dict):
                entry["id"] = normalize_report_id(meta.get("report_id") or entry["id"])
                entry["title"] = meta.get("title") or entry["title"]
                entry["subtitle"] = meta.get("subtitle") or ""
        except json.JSONDecodeError:
            pass

    return {
        "version": 1,
        "default_report_id": entry["id"],
        "reports": [entry],
    }


def load_reports_index() -> dict:
    if not REPORTS_INDEX.exists():
        return fallback_reports_index()

    payload = json.loads(REPORTS_INDEX.read_text(encoding="utf-8"))
    reports = payload.get("reports")
    if not isinstance(reports, list) or not reports:
        raise ValueError("reports.json must contain a non-empty reports array.")

    normalized_reports = []
    for index, raw_entry in enumerate(reports):
        if not isinstance(raw_entry, dict):
            continue
        report_id = normalize_report_id(raw_entry.get("id") or f"report_{index + 1}")
        entry = {
            **raw_entry,
            "id": report_id,
            "title": raw_entry.get("title") or report_id,
            "subtitle": raw_entry.get("subtitle") or "",
            "file": raw_entry.get("file") or ("report.json" if index == 0 else f"reports/{report_id}.json"),
        }
        normalized_reports.append(entry)

    if not normalized_reports:
        raise ValueError("reports.json does not define any valid report entries.")

    default_report_id = normalize_report_id(payload.get("default_report_id") or normalized_reports[0]["id"])
    if not any(entry["id"] == default_report_id for entry in normalized_reports):
        default_report_id = normalized_reports[0]["id"]

    return {
        **payload,
        "default_report_id": default_report_id,
        "reports": normalized_reports,
    }


def save_reports_index(reports_index: dict) -> None:
    REPORTS_INDEX.parent.mkdir(parents=True, exist_ok=True)
    REPORTS_INDEX.write_text(
        json.dumps(reports_index, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )


def find_report_entry(reports_index: dict, report_id: str) -> tuple[int, dict]:
    normalized_id = normalize_report_id(report_id)
    for index, entry in enumerate(reports_index.get("reports", [])):
        if not isinstance(entry, dict):
            continue
        if normalize_report_id(entry.get("id")) == normalized_id:
            return index, entry
    raise LookupError(f"Unknown report id: {normalized_id}")


def unique_report_id(value: str | None, existing_ids: set[str]) -> str:
    base = normalize_report_id(value)
    if base == "report":
        base = f"report_{datetime.now().strftime('%Y%m%d_%H%M%S')}"

    candidate = base
    counter = 2
    while candidate in existing_ids:
        candidate = f"{base}_{counter}"
        counter += 1
    return candidate


def build_default_report(report_id: str, title: str, subtitle: str) -> dict:
    return {
        "version": 1,
        "meta": {
            "report_id": report_id,
            "title": title,
            "subtitle": subtitle,
            "language": "zh-CN",
            "rendering_mode": "long_page_sections",
            "numbering_style": "page_labels_only",
            "design_principles": [
                "one_key_point_per_module",
                "visuals_support_claims",
                "modular_and_editable",
            ],
        },
        "display": {
            "prefer_visuals_over_text": True,
            "use_placeholders_when_image_missing": True,
            "allow_inline_editing": True,
            "allow_image_replacement": True,
        },
        "modules": [
            {
                "id": "opening_structure",
                "label": "Page 1",
                "nav_title": "汇报主线",
                "title": "这次汇报先确定一条主线",
                "question": "这次汇报最希望推进什么判断？",
                "takeaway": "先把汇报压缩成一句话：这次不是罗列工作量，而是让听众理解一个判断如何被证据支持、如何引出下一步动作。",
                "layout": {"type": "text_points", "emphasis": "main_thread"},
                "brief_points": [
                    "主线：这次汇报要回答的核心问题",
                    "证据：最能支撑主线的两个具体结果",
                    "动作：汇报结束后希望推进的下一步",
                ],
                "body": [
                    {
                        "type": "paragraph",
                        "content": "使用这份模板时，先把标题改成结论句，再把右侧主句写成对这个结论的解释。",
                    }
                ],
                "formulas": [],
                "visuals": [],
            }
        ],
    }


def build_new_report(report_id: str, title: str, subtitle: str) -> dict:
    if REPORT_TEMPLATE.exists():
        try:
            payload = json.loads(REPORT_TEMPLATE.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            payload = build_default_report(report_id, title, subtitle)
    else:
        payload = build_default_report(report_id, title, subtitle)

    payload["version"] = payload.get("version", 1)
    payload["meta"] = payload.get("meta") if isinstance(payload.get("meta"), dict) else {}
    payload["meta"]["report_id"] = report_id
    payload["meta"]["title"] = title
    payload["meta"]["subtitle"] = subtitle
    if not isinstance(payload.get("modules"), list) or not payload["modules"]:
        payload["modules"] = build_default_report(report_id, title, subtitle)["modules"]
    return payload


def resolve_report_entry(query: str) -> tuple[dict, dict]:
    reports_index = load_reports_index()
    requested = parse_qs(query).get("report", [""])[0]
    report_id = normalize_report_id(requested) if requested else reports_index["default_report_id"]
    for entry in reports_index["reports"]:
        if entry["id"] == report_id:
            return entry, reports_index
    raise LookupError(f"Unknown report id: {report_id}")


def update_reports_index_metadata(report_id: str, payload: dict) -> None:
    if not REPORTS_INDEX.exists():
        return

    try:
        reports_index = json.loads(REPORTS_INDEX.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return

    meta = payload.get("meta") if isinstance(payload, dict) else {}
    if not isinstance(meta, dict):
        return

    for entry in reports_index.get("reports", []):
        if not isinstance(entry, dict):
            continue
        if normalize_report_id(entry.get("id")) != report_id:
            continue
        if meta.get("title"):
            entry["title"] = meta["title"]
        if "subtitle" in meta:
            entry["subtitle"] = meta.get("subtitle") or ""
        break

    save_reports_index(reports_index)


class ReportHandler(SimpleHTTPRequestHandler):
    def log_message(self, format: str, *args) -> None:  # noqa: A003
        return

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/reports":
            return self.handle_get_reports()
        if path == "/api/report":
            return self.handle_get_report(parsed.query)
        if path == "/api/schema":
            schema_path = CONTENT_DIR / "editor_schema.yaml"
            return self.serve_file(schema_path)
        if path in {"/", "/index.html"}:
            return self.serve_file(WEB_DIR / "index.html")
        if path in {"/editor", "/editor.html"}:
            return self.serve_file(WEB_DIR / "editor.html")
        if path.startswith("/web/"):
            return self.serve_file(WEB_DIR / path.removeprefix("/web/"))
        if path.startswith("/report-assets/"):
            return self.serve_file(REPORT_ASSETS_DIR / path.removeprefix("/report-assets/"))
        if path.startswith("/repo-assets/"):
            return self.serve_file(REPO_ASSETS_DIR / path.removeprefix("/repo-assets/"))

        self.send_error(HTTPStatus.NOT_FOUND, "File not found")

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/reports":
            return self.handle_create_report()
        if path == "/api/reports/rename":
            return self.handle_rename_report()
        if path == "/api/reports/delete":
            return self.handle_delete_report()
        if path == "/api/report":
            return self.handle_save_report(parsed.query)
        if path == "/api/upload":
            return self.handle_upload()

        self.send_error(HTTPStatus.NOT_FOUND, "API route not found")

    def serve_file(self, file_path: Path) -> None:
        if not file_path.exists() or not file_path.is_file():
            self.send_error(HTTPStatus.NOT_FOUND, "File not found")
            return

        data = file_path.read_bytes()
        content_type = guess_content_type(file_path)
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store, max-age=0")
        self.end_headers()
        self.wfile.write(data)

    def read_json_body(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length) if length else b"{}"
        return json.loads(body.decode("utf-8"))

    def handle_get_reports(self) -> None:
        try:
            reports_index = load_reports_index()
        except (ValueError, json.JSONDecodeError) as exc:
            json_response(self, HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})
            return
        json_response(self, HTTPStatus.OK, reports_index)

    def handle_create_report(self) -> None:
        try:
            payload = self.read_json_body()
        except json.JSONDecodeError as exc:
            json_response(self, HTTPStatus.BAD_REQUEST, {"error": f"Invalid JSON: {exc}"})
            return

        title = str(payload.get("title") or "").strip() if isinstance(payload, dict) else ""
        subtitle = str(payload.get("subtitle") or "").strip() if isinstance(payload, dict) else ""
        requested_id = str(payload.get("report_id") or payload.get("id") or title).strip() if isinstance(payload, dict) else ""
        if not title:
            json_response(self, HTTPStatus.BAD_REQUEST, {"error": "title is required"})
            return

        try:
            reports_index = load_reports_index()
        except (ValueError, json.JSONDecodeError) as exc:
            json_response(self, HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})
            return

        existing_ids = {entry["id"] for entry in reports_index["reports"]}
        report_id = unique_report_id(requested_id, existing_ids)
        relative_file = f"reports/{report_id}.json"
        report_path = content_file(relative_file)
        report = build_new_report(report_id, title, subtitle)

        entry = {
            "id": report_id,
            "title": title,
            "subtitle": subtitle,
            "file": relative_file,
            "description": "通过网页新建的汇报。",
        }

        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(
            json.dumps(report, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        reports_index["reports"].append(entry)
        save_reports_index(reports_index)

        json_response(
            self,
            HTTPStatus.CREATED,
            {
                "ok": True,
                "report_id": report_id,
                "entry": entry,
                "report": report,
                "reports_index": reports_index,
            },
        )

    def handle_rename_report(self) -> None:
        try:
            payload = self.read_json_body()
        except json.JSONDecodeError as exc:
            json_response(self, HTTPStatus.BAD_REQUEST, {"error": f"Invalid JSON: {exc}"})
            return

        report_id = str(payload.get("report_id") or payload.get("id") or "").strip() if isinstance(payload, dict) else ""
        title = str(payload.get("title") or "").strip() if isinstance(payload, dict) else ""
        subtitle = str(payload.get("subtitle") or "").strip() if isinstance(payload, dict) else ""
        if not report_id:
            json_response(self, HTTPStatus.BAD_REQUEST, {"error": "report_id is required"})
            return
        if not title:
            json_response(self, HTTPStatus.BAD_REQUEST, {"error": "title is required"})
            return

        try:
            reports_index = load_reports_index()
            _, entry = find_report_entry(reports_index, report_id)
            report_path = content_file(entry["file"])
        except (LookupError, ValueError, json.JSONDecodeError) as exc:
            json_response(self, HTTPStatus.NOT_FOUND, {"error": str(exc)})
            return

        if not report_path.exists():
            json_response(self, HTTPStatus.NOT_FOUND, {"error": f"{entry['file']} not found"})
            return

        try:
            report = json.loads(report_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            report = build_default_report(entry["id"], title, subtitle)
        if not isinstance(report, dict):
            report = build_default_report(entry["id"], title, subtitle)

        meta = report.get("meta")
        if not isinstance(meta, dict):
            meta = {}
            report["meta"] = meta
        meta["report_id"] = entry["id"]
        meta["title"] = title
        meta["subtitle"] = subtitle

        report_path.write_text(
            json.dumps(report, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

        entry["title"] = title
        entry["subtitle"] = subtitle
        save_reports_index(reports_index)

        json_response(
            self,
            HTTPStatus.OK,
            {
                "ok": True,
                "report_id": entry["id"],
                "entry": entry,
                "report": report,
                "reports_index": reports_index,
            },
        )

    def handle_delete_report(self) -> None:
        try:
            payload = self.read_json_body()
        except json.JSONDecodeError as exc:
            json_response(self, HTTPStatus.BAD_REQUEST, {"error": f"Invalid JSON: {exc}"})
            return

        report_id = str(payload.get("report_id") or payload.get("id") or "").strip() if isinstance(payload, dict) else ""
        if not report_id:
            json_response(self, HTTPStatus.BAD_REQUEST, {"error": "report_id is required"})
            return

        try:
            reports_index = load_reports_index()
            delete_index, entry = find_report_entry(reports_index, report_id)
            report_path = content_file(entry["file"])
        except (LookupError, ValueError, json.JSONDecodeError) as exc:
            json_response(self, HTTPStatus.NOT_FOUND, {"error": str(exc)})
            return

        reports = reports_index.get("reports", [])
        if len(reports) <= 1:
            json_response(self, HTTPStatus.BAD_REQUEST, {"error": "至少需要保留一份汇报。"})
            return

        deleted_entry = reports.pop(delete_index)
        next_index = delete_index if delete_index < len(reports) else len(reports) - 1
        next_report_id = reports[next_index]["id"]
        if reports_index.get("default_report_id") == deleted_entry["id"]:
            reports_index["default_report_id"] = next_report_id

        save_reports_index(reports_index)

        if report_path.exists() and report_path.is_file():
            report_path.unlink()
            parent = report_path.parent
            if parent != CONTENT_DIR and parent.exists() and not any(parent.iterdir()):
                parent.rmdir()

        json_response(
            self,
            HTTPStatus.OK,
            {
                "ok": True,
                "deleted_report_id": deleted_entry["id"],
                "deleted_entry": deleted_entry,
                "next_report_id": next_report_id,
                "reports_index": reports_index,
            },
        )

    def handle_get_report(self, query: str) -> None:
        try:
            entry, _ = resolve_report_entry(query)
            report_path = content_file(entry["file"])
        except (LookupError, ValueError, json.JSONDecodeError) as exc:
            json_response(self, HTTPStatus.NOT_FOUND, {"error": str(exc)})
            return

        if not report_path.exists():
            json_response(self, HTTPStatus.NOT_FOUND, {"error": f"{entry['file']} not found"})
            return
        payload = json.loads(report_path.read_text(encoding="utf-8"))
        json_response(self, HTTPStatus.OK, payload)

    def handle_save_report(self, query: str) -> None:
        try:
            entry, _ = resolve_report_entry(query)
            report_path = content_file(entry["file"])
        except (LookupError, ValueError, json.JSONDecodeError) as exc:
            json_response(self, HTTPStatus.NOT_FOUND, {"error": str(exc)})
            return

        try:
            payload = self.read_json_body()
        except json.JSONDecodeError as exc:
            json_response(self, HTTPStatus.BAD_REQUEST, {"error": f"Invalid JSON: {exc}"})
            return

        if not isinstance(payload, dict) or not isinstance(payload.get("modules"), list):
            json_response(
                self,
                HTTPStatus.BAD_REQUEST,
                {"error": "Payload must be an object with a modules array."},
            )
            return

        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        update_reports_index_metadata(entry["id"], payload)
        json_response(self, HTTPStatus.OK, {"ok": True, "saved_to": str(report_path), "report_id": entry["id"]})

    def handle_upload(self) -> None:
        try:
            payload = self.read_json_body()
        except json.JSONDecodeError as exc:
            json_response(self, HTTPStatus.BAD_REQUEST, {"error": f"Invalid JSON: {exc}"})
            return

        filename = sanitize_filename(payload.get("filename", "upload.bin"))
        data_url = payload.get("dataUrl")
        if not isinstance(data_url, str):
            json_response(self, HTTPStatus.BAD_REQUEST, {"error": "Missing dataUrl"})
            return

        try:
            content, mime = parse_data_url(data_url)
        except ValueError as exc:
            json_response(self, HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
        stem = Path(filename).stem
        suffix = Path(filename).suffix
        if not suffix and mime:
            suffix = mimetypes.guess_extension(mime) or ""

        candidate = UPLOAD_DIR / f"{stem}{suffix}"
        counter = 1
        while candidate.exists():
            candidate = UPLOAD_DIR / f"{stem}_{counter}{suffix}"
            counter += 1

        candidate.write_bytes(content)
        asset_path = f"/report-assets/uploaded/{candidate.name}"
        json_response(
            self,
            HTTPStatus.OK,
            {"ok": True, "asset_path": asset_path, "filename": candidate.name},
        )


def main() -> None:
    REPORT_ASSETS_DIR.mkdir(parents=True, exist_ok=True)
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer((HOST, PORT), ReportHandler)
    base_url = f"http://{HOST}:{PORT}"
    print(f"Progress report server running at {base_url}")
    print(f"Viewer : {base_url}/")
    print(f"Editor : {base_url}/editor")
    print(f"Reports: {base_url}/api/reports")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping server...")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
