# Moderation

Chromaticc takes uploads, so it needs a moderation path. This is what exists
now, what it can actually do, and what you must do the day someone uploads
something illegal.

## The one thing to understand first

**There is no such thing as a reliable CSAM detector you can bolt onto a site.**

Image classifiers are good at "this looks like blood" and terrible at "this is
a crime scene photo of a child". Every serious platform detects known child
sexual abuse material by **matching file hashes** against a vetted database of
material that was already identified and removed — PhotoDNA (Microsoft), CSAI
Match (Google), or a regional hotline's hash list. Access to those databases is
granted to platforms, not to anyone who asks, and you are expected to report
matches to the authorities.

So the pipeline here is three separate things:

| Layer | What it does | What it can't do |
|---|---|---|
| `Sightengine` classifier | gore, explicit nudity, suggestive imagery | recognise illegal content |
| `blocked_hashes` table | refuses media that was already confirmed bad | know what it hasn't seen |
| `reports` table + alert | a human flags a page, you look | replace looking |

That is the honest version. Anything claiming more is selling you something.

## What is wired up

- `api/_lib.js` — shared server helpers: the pool, session lookup, hash
  blocklist check, Sightengine call, verdict (`allow` / `review` / `block`),
  event log, webhook alert.
- `api/upload.js` — runs every file through it **before** `put()`. A `block`
  never reaches blob storage and the temp file is deleted.
- `api/report.js` — public reporting endpoint. `csam` reports are stored as
  `critical` and alerted immediately.
- `scripts/setup-db.sh` — creates `blocked_hashes`, `moderation_events` and
  `reports` in whatever `DATABASE_URL` points at.
- `public/report.html` — the form users land on.

## Setup

1. Run the schema (`DATABASE_URL` needs to be exported in this shell):

   ```bash
   ./scripts/setup-db.sh
   ```

2. Create a Sightengine account and take the free tier (it covers a few
   thousand checks a month), then set these in Vercel → Project → Settings →
   Environment Variables:

   | Variable | Required | Default |
   |---|---|---|
   | `SIGHTENGINE_USER` | yes, to scan | — |
   | `SIGHTENGINE_SECRET` | yes, to scan | — |
   | `MODERATION_MODELS` | no | `nudity-2.1,offensive-2.0,gore-2.0` |
   | `MODERATION_GORE_THRESHOLD` | no | `0.6` |
   | `MODERATION_NSFW_THRESHOLD` | no | `0.65` |
   | `MODERATION_SUGGESTIVE_THRESHOLD` | no | `0.9` |
   | `MODERATION_ENFORCE` | no | off — `1` refuses uploads that can't be scanned |
   | `MODERATION_WEBHOOK_URL` | no | Discord webhook for flags |
   | `REPORT_SALT` | no | salts the reporter hash |

3. Redeploy so the env vars are picked up.

Without credentials the site still works: uploads are allowed, the event is
logged as `moderation-not-configured`, and nothing is scanned. Set
`MODERATION_ENFORCE=1` once the credentials are in, so a provider outage fails
closed instead of open.

## Reviewing

```sql
-- what needs a human
SELECT id, user_id, page, verdict, reason, round(score, 3), created_at
FROM moderation_events
WHERE reviewed = false AND verdict <> 'allow'
ORDER BY created_at DESC;

-- hide it, then confirm the hash so the same file is refused forever
INSERT INTO blocked_hashes (hash, reason, note)
VALUES ('<hash from the row above>', 'gore', 'review #123');
UPDATE moderation_events SET reviewed = true, reviewed_by = 'you' WHERE id = 123;
```

A `block` verdict is refused at upload. A `review` verdict is stored and
flagged — that is deliberate, so that a false positive on a suggestive photo
doesn't break someone's page. Look at the queue.

## If someone uploads CSAM

This is the part that matters and it is not a code problem.

1. **Do not open it, do not screenshot it, do not send it to anyone.** Viewing
   or sharing it is a crime in most jurisdictions, including to "check".
2. **Preserve, don't delete.** Keep the file and the account records
   (user id, IP, timestamps, upload log) in restricted storage. Deleting
   evidence before a report is its own problem.
3. **Remove it from public view immediately** — take the page down, don't just
   hide the widget.
4. **Report to the authority that handles this**, today, not "when you get to
   it":
   - US: NCMEC CyberTipline — <https://report.cybertip.org> (18 U.S.C. § 2258A
     makes reporting by providers mandatory)
   - UK: IWF — <https://report.iwf.org.uk>, or the police
   - EU/elsewhere: your national hotline via <https://www.inhope.org>
5. **Tell your host.** Vercel and the blob provider have abuse channels and
   their own obligations.
6. **Get actual legal advice.** This file is engineering notes, not a legal
   opinion, and the rules differ by country and by how your site is
   incorporated.

## Getting real hash matching

Once the site is big enough to justify it:

- **Cloudflare CSAM Scanning Tool** — free, but only for domains proxied
  through Cloudflare. It scans uploads, quarantines matches and reports to
  NCMEC for you. This is the cheapest real answer for a small site.
- **PhotoDNA Cloud Service** (Microsoft) — requires an application and a
  moderation policy.
- **Google CSAI Match** — partner access, for platforms with volume.

Until one of those is in place, the pipeline above plus a human reading reports
is the correct level of defence. Don't advertise a detector you don't have.

## False positives

Gore thresholds will flag medical photos and horror art. Explicit-nudity
thresholds will flag art and swimming photos. That is why `block` is reserved
for high-confidence scores and everything else lands in `review` with the
uploader's page attached, so you can judge it in context.
