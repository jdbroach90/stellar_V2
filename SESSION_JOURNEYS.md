# CodeJet session journeys

The private analytics report now links each session to its recorded page and
event history. This extends the existing first-party collector and uses its
database, admin credentials, Front Door checks and retention period.

## Open a journey

1. Open `https://codejet.app/_cj/analytics?days=7` and use the existing login.
2. Select **View journey** or the page-open count beside a session.
3. Review the page sequence, video/form activity, and expandable event timeline.
4. Select **Download journey CSV** for the individual events and timing fields.

The routes are:

```text
/_cj/analytics/visits/<visit_id>
/_cj/analytics/visits/<visit_id>/events.csv
```

The report and export require the same Basic or Bearer authentication as the
existing analytics page. There are no credentials in URLs. The original
aggregate CSV remains compatible with existing consumers. Each journey is
limited to its first 5,000 retained events; the page and CSV header identify a
truncated result. A visit outside retention returns 404.

## How to interpret the history

| Signal | What it establishes |
| --- | --- |
| Page opened | One recorded document load. A refresh is another load. |
| Reload / back-forward | Browser navigation type when available. |
| Navigation | A recorded link choice, same-page section movement, or explicitly marked automatic navigation. A link choice alone does not prove the target loaded. |
| Page restored | The same document returned from the browser's back-forward cache. This does not add a page open. |
| Measured page time | Cumulative time the document was resident, visible or hidden, excluding cache suspension. |
| Visible time | Cumulative time the browser reported the tab visible. It does not establish attention. |
| Observed event span | Time between server receipts. It is not measured dwell time or a guaranteed departure timestamp. |
| Play requested | A trusted Play/Replay button interaction captured by the application. |
| Video paused / resumed / seeked | A player event; its initiator remains unknown unless the app recorded an explicit user action. |
| Coverage | Player-reported played ranges, not merely the furthest position reached. |
| Form visible | The contact form intersected the viewport while the tab was visible. |
| Form started | The first trusted input/change on an editable field. Focus alone does not count. |
| Submit attempted | A browser submit event. It does not establish successful validation or delivery. |
| Form accepted | The server validated the inquiry and SMTP accepted it. Final mailbox delivery is not verified. |

The current retail landing page and `/demo` use click-to-play. At completion,
the end card is shown on the existing page. The contact CTA moves to an inline
form. No automatic redirect has been added. Consequently, video completion and
that CTA do not by themselves explain additional page opens.

This release also fixes the iframe's old `autoplay=false` query parameter.
Cloudflare treats the presence of that parameter as an autoplay request even
when its value is `false`; the local browser check reproduced playback behind
the Play overlay before any click. Both embeds now omit the `autoplay` and
`muted` flags and use metadata preload. The existing Play handler starts with
sound. See [Cloudflare's player options](https://developers.cloudflare.com/stream/viewing-videos/using-the-stream-player/#basic-options).
Earlier playback records therefore cannot establish deliberate Play clicks.

### Earlier sessions

The original collector already stored page paths and video events with server
timestamps. These retained events appear immediately after the upgrade; no
backfill or separate import is needed. Earlier sessions do **not** contain
navigation causes, document identifiers, form activity or measured visible time.
Those values remain unrecorded. Older video events are associated with the
preceding opening of the same path by receipt order, explicitly labeled as an
inference. Delayed delivery can make that association uncertain.

An absent event does not establish that an action never happened. Browser
blocking, privacy signals, interrupted requests and disabled collection can
all leave gaps. No historical URL, click or form submission is invented.

### Timing and ordering

Enhanced events have a document ID, event ID, sequence, cumulative elapsed and
visible counters, raw browser clock, and server receipt time. Journey timestamps
align monotonic elapsed counters to server receipt times within each document
residency segment. A back-forward cache restoration starts another segment.
This prevents a visitor's incorrect clock from placing a server-accepted form
before the page that contained it. Raw browser and server times remain in the
timeline and CSV; the aligned time is an estimate affected by delivery delays
and missing events. Older events and server acceptance use server receipt time.

## Storage, privacy and compatibility

- The existing `visits` and `events` tables are retained unchanged. An additive
  `event_details` table stores validated optional context and is created on
  first use. Foreign-key deletion keeps it within the existing retention policy.
- Existing clients without enhanced context remain supported. Event IDs
  deduplicate retries and departure flushes. Token renewal reuses a document's
  original page-open ID instead of creating a false page open.
- Context accepts fixed fields and enums only. Paths are restricted to the
  public route names and known section IDs. The existing five campaign tags
  remain separate; arbitrary query strings and external URLs are excluded.
- No name, email, company, message, keystroke or field value is added to
  analytics. The form bridge contains only opaque signed/session identifiers.
- Accepted forms are generated only by the server after the existing validation
  and SMTP path succeeds. `/event` cannot create an accepted-form event.
- The contact route uses the signed visit and its bound page's previously
  authenticated network context. It does not trust new IP headers on the form
  request or require extending the `/_cj/*` Front Door origin-secret rule.
- Global Privacy Control and Do Not Track suppress collection. Analytics errors
  cannot block playback, navigation, or contact delivery. Google tag and
  accepted-lead conversion behavior are preserved.

## Deployment and verification

Deploy through the existing **`master` → Render** workflow. No new service,
Python dependency, environment variable, database reset or Azure rule is needed.
Preserve the existing persistent disk and analytics configuration. The additive
table is safe for older application code to ignore if a release is rolled back.
Versioned public-script URLs load the upgraded tracker after deployment.

Run the checks from the repository's Python environment:

```text
python -m unittest discover -s tests -v
node --test tests/test_analytics_client.js tests/test_demo_funnel.js tests/test_journey_client.js
python -m unittest discover -s growth/tools -p "test_*.py" -v
python growth/campaigns/build_campaign_assets.py --check
python scripts/check_search.py --local
git diff --check
```

Automated contact tests mock reCAPTCHA and SMTP. They do not send messages or
submit real conversions. Admin UI previews use sample records only. After
release, the private report can be checked using the existing owner login.

## Branch audit for this release

The review began from `master` at `66cad8ec3401c105323ad664c6ecbbe68e60ecad`.
The earlier analytics, privacy-footer, retail-campaign and landing-design work
was already incorporated. Both available older local checkouts were clean;
the original local analytics files matched the merged version exactly.

Draft PR #1, `release/faber-candidate-local` targeting `main`, is separate
outstanding work. It adds an optional site-wide origin guard and explicitly
requires Azure origin-security verification before deployment. The session
journey feature does not depend on it. GitHub's older default `main` is not the
production line documented for this project.
