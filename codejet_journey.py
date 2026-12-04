"""Read-only presentation of recorded analytics events, including older visits.

Browser timing is best effort. Missing context is never replaced with invented
navigation intent, form activity, visible time or human-attention claims.
"""

import json
from datetime import datetime, timezone


EVENT_LABELS = {
    "page_view": "Page opened",
    "page_heartbeat": "Page timing update",
    "page_hidden": "Tab hidden",
    "page_visible": "Tab visible",
    "page_exit": "Page departure reported",
    "page_restored": "Page restored from browser history",
    "navigation": "Navigation recorded",
    "video_play_requested": "Play requested",
    "video_started": "Video started",
    "video_progress": "Video progress",
    "video_paused": "Video paused",
    "video_resumed": "Video resumed",
    "video_seeked": "Video position changed",
    "video_ended": "Video end reached",
    "form_impression": "Contact form visible",
    "form_started": "Contact form started",
    "form_submit_attempt": "Contact form submit attempted",
    "form_submitted": "Contact form accepted by server",
}
NAVIGATION_TYPES = {
    "navigate": "New navigation", "reload": "Reload", "back_forward": "Back / forward",
    "restore": "Restored from history", "unknown": "Unknown",
}
NAVIGATION_CAUSES = {
    "link_click": "Link click", "video_end": "Video completion",
    "form_submit": "Form submission", "history": "Browser history", "unknown": "Unknown",
}
INITIATORS = {"manual": "Manual", "automatic": "Automatic", "unknown": "Unknown"}
EVENT_CSV_FIELDS = (
    "event_id", "visit_id", "page_view_id", "event_type", "page", "path",
    "timestamp_utc", "received_at_utc", "client_at_utc", "time_source", "page_association", "sequence",
    "navigation_type", "navigation_cause", "initiator", "target_path", "source_path",
    "elapsed_seconds", "visible_seconds", "visibility", "form_id", "interaction",
    "position_seconds", "duration_seconds", "played_seconds",
)


def _iso(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _maximum(values):
    known = [value for value in values if value is not None]
    return round(max(known), 2) if known else None


def _align_browser_events(events):
    """Put monotonic browser counters on the server timeline.

    Raw Date.now timestamps are useful diagnostics, not a common clock with the
    server. Within each document residency segment, the smallest observed
    receive-minus-elapsed offset estimates its start without adding delivery
    delays twice. A cache restore starts a new segment because the counter
    deliberately excludes time spent away. Every raw receipt/clock is retained.
    """
    by_page = {}
    for event in events:
        context = event["context"]
        if event.get("page_view_id") and context.get("elapsed_seconds") is not None:
            by_page.setdefault(event["page_view_id"], []).append(event)
    for page_events in by_page.values():
        page_events.sort(key=lambda e: (e.get("sequence") or 0, e["storage_order"]))
        segments = []
        segment = []
        for event in page_events:
            if event["event_type"] == "page_restored" and segment:
                segments.append(segment)
                segment = []
            segment.append(event)
        if segment:
            segments.append(segment)
        for segment in segments:
            offset = min(event["received_at"] - event["context"]["elapsed_seconds"] for event in segment)
            for event in segment:
                event["occurred_at"] = offset + event["context"]["elapsed_seconds"]
                event["timestamp_utc"] = _iso(event["occurred_at"])
                event["time_source"] = "aligned"


def _description(event, context):
    kind = event["event_type"]
    if kind == "page_view":
        description = NAVIGATION_TYPES.get(context.get("navigation_type"), "Navigation type not recorded")
        if context.get("navigation_cause") not in (None, "unknown"):
            description += "; " + NAVIGATION_CAUSES[context["navigation_cause"]].lower()
        return description + "."
    if kind == "navigation":
        source = context.get("source_path", context.get("path", event["page"]))
        target = context.get("target_path", "destination not recorded")
        description = source + " to " + target + "."
        if source.split("#", 1)[0] == target.split("#", 1)[0]:
            description += " Same-page navigation does not add a page open."
        return description
    if kind.startswith("video_"):
        parts = []
        if context.get("interaction") in {"play_button", "replay_button"}:
            parts.append("Play button activated" if context["interaction"] == "play_button" else "Replay button activated")
        if event["position_seconds"] is not None:
            parts.append(f"Position {event['position_seconds']:g}s")
        if event["played_seconds"] is not None:
            parts.append(f"Reported played ranges {event['played_seconds']:g}s")
        if event["duration_seconds"] and event["played_seconds"] is not None:
            coverage = min(100, 100 * event["played_seconds"] / event["duration_seconds"])
            parts.append(f"Coverage {coverage:.1f}%")
        if kind in {"video_paused", "video_resumed", "video_seeked"} and context.get("initiator") != "manual":
            parts.append("The player did not identify who caused this action")
        return "; ".join(parts) + "." if parts else "Player event recorded; playback metrics unavailable."
    descriptions = {
        "page_heartbeat": "Cumulative page timing snapshot; this is not an additional page open.",
        "page_hidden": "The browser reported that the tab became hidden.",
        "page_visible": "The browser reported that the tab became visible.",
        "page_exit": "The browser reported pagehide. This is a best-effort departure signal.",
        "page_restored": "The existing document returned from the back/forward cache; no additional page open.",
        "form_impression": "The contact form intersected the viewport while the tab was visible.",
        "form_started": "A trusted input or change was observed. No field values were recorded.",
        "form_submit_attempt": "A submit attempt was observed. Server acceptance is recorded separately.",
        "form_submitted": "The server validated the inquiry and SMTP accepted it. Final inbox delivery is not verified.",
    }
    return descriptions.get(kind, "Recorded event.")


def build_journey(visit, records, *, retention, truncated=False):
    """Build a bounded, escaped-at-rendering view from already validated records."""
    events = []
    for record in records:
        event = dict(record)
        context = json.loads(event.pop("details_json") or "{}")
        received = event["received_at"]
        client_ms = event.get("client_time_ms")
        client_at = client_ms / 1000 if client_ms is not None else None
        event.update(
            context=context, path=context.get("path", event["page"]), occurred_at=received,
            time_source="server", timestamp_utc=_iso(received),
            received_at_utc=_iso(received), client_at_utc=_iso(client_at) if client_at is not None else None,
            label=EVENT_LABELS.get(event["event_type"], "Recorded event"),
            initiator_label=INITIATORS.get(context.get("initiator"), "Not recorded"),
            is_legacy=not context, page_number=None,
            category=("video" if event["event_type"].startswith("video_") else
                      "form" if event["event_type"].startswith("form_") else
                      "navigation" if event["event_type"] == "navigation" else "page"),
        )
        event["detail"] = _description(event, context)
        events.append(event)
    _align_browser_events(events)
    events.sort(key=lambda e: (e["occurred_at"], e.get("sequence") or 0, e["storage_order"]))

    pages = []
    page_by_id = {}
    for event in events:
        if event["event_type"] != "page_view":
            continue
        context = event["context"]
        page = {
            "number": len(pages) + 1, "page_view_id": event["event_id"],
            "path": event["path"], "opened_at_utc": event["timestamp_utc"],
            "last_event_at_utc": event["received_at_utc"], "time_source": event["time_source"],
            "elapsed_seconds": None, "visible_seconds": None, "observed_span_seconds": 0,
            "navigation_type_label": NAVIGATION_TYPES.get(context.get("navigation_type"), "Not recorded"),
            "navigation_cause_label": NAVIGATION_CAUSES.get(context.get("navigation_cause"), "Not recorded"),
            "is_legacy": not context, "event_count": 0, "_events": [],
        }
        pages.append(page)
        page_by_id[event["event_id"]] = page

    # Older events lack document IDs. Their path is recorded, but their grouping
    # under a same-path load is only inferred from server receipt order.
    preceding_by_path = {}
    for event in sorted(events, key=lambda e: (e["received_at"], e["storage_order"])):
        if event["event_type"] == "page_view":
            preceding_by_path[event["page"]] = page_by_id[event["event_id"]]
        page_id = event.get("page_view_id") or (event["event_id"] if event["event_type"] == "page_view" else None)
        page = page_by_id.get(page_id) if page_id else preceding_by_path.get(event["page"])
        event["page_association"] = "recorded" if page_id else "inferred" if page else "unknown"
        if page:
            page["_events"].append(event)
            event["page_number"] = page["number"]

    for page in pages:
        page_events = page.pop("_events")
        page["event_count"] = len(page_events)
        if not page_events:
            continue
        first = min(event["received_at"] for event in page_events)
        last = max(event["received_at"] for event in page_events)
        page["observed_span_seconds"] = round(last - first, 2)
        page["last_event_at_utc"] = _iso(last)
        page["elapsed_seconds"] = _maximum(event["context"].get("elapsed_seconds") for event in page_events)
        page["visible_seconds"] = _maximum(event["context"].get("visible_seconds") for event in page_events)

    earliest = min((event["occurred_at"] for event in events), default=visit["created_at"])
    for event in events:
        event["since_start_seconds"] = round(event["occurred_at"] - earliest, 2)
    count = lambda name: sum(event["event_type"] == name for event in events)
    known_visible = [page["visible_seconds"] for page in pages if page["visible_seconds"] is not None]
    summary = {
        "page_views": len(pages), "event_count": len(events),
        "video_started": count("video_started"), "end_reached": count("video_ended"),
        "max_coverage_percent": _maximum(
            min(100, 100 * event["played_seconds"] / event["duration_seconds"])
            for event in events if event["duration_seconds"] and event["played_seconds"] is not None
        ),
        "max_played_seconds": _maximum(event["played_seconds"] for event in events),
        "form_impressions": count("form_impression"), "form_starts": count("form_started"),
        "form_attempts": count("form_submit_attempt"), "form_submissions": count("form_submitted"),
        "visible_seconds": round(sum(known_visible), 2) if known_visible else None,
        "elapsed_seconds": round(visit["last_seen"] - visit["created_at"], 2),
        "enhanced_pages": sum(not page["is_legacy"] for page in pages),
        "legacy_pages": sum(page["is_legacy"] for page in pages),
    }
    public_visit = {key: visit[key] for key in (
        "visit_id", "landing_page", "referrer_host", "ip_source", "probable_bot",
        "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term",
    )}
    public_visit.update(first_seen_utc=_iso(visit["created_at"]), last_seen_utc=_iso(visit["last_seen"]),
                        first_public_ip=visit["first_ip"], last_public_ip=visit["last_ip"])
    return {"visit": public_visit, "summary": summary, "pages": pages, "events": events,
            "retention": retention, "truncated": truncated}
