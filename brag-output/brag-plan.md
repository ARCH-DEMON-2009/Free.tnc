# brag-plan.md — TNC Nursing full-platform video

## Input
Project: TNC Nursing (this repo) — nursing exam-prep platform on https://tncc.sunlo.xyz
Focus for this cut: the **full site and every major feature** — hero, stats, courses, video lectures, e-notes, mock tests, leaderboard/streaks, analytics, referral program, push notifications, and premium.

## One sentence
TNC Nursing is India's all-in-one nursing exam-prep platform: 90+ courses, 59,000+ video lectures, 6,700+ mock tests, leaderboards, streaks, referrals and push reminders — all at tncc.sunlo.xyz.

## Audience / value
Nursing aspirants preparing for NORCET, AIIMS, ESIC, CHO, DSSSB, RUHS and state exams who want structured study, daily practice and a reason to bring their study group along.

## The hook (first 3s)
"Make your next attempt count." lands over the brand gradient — the promise of the platform first, then the feature tour.

## Tone
`default` — confident, clean, energetic. Music 120 BPM, cuts on the beat.

## Visual identity (from the repo)
- Brand gradient (deep blue → indigo), amber accent, emerald success
- Cards: white, large radius, soft shadow, slate text
- Type: heavy black headings; gradient text for hero

## Storyboard (30s, 30fps = 900 frames)

| # | Time | Scene | On screen | Motion |
|---|---|---|---|---|
| 1 | 0.0–3.0s | Hero | Brand pill, “Make your next attempt count.”, subline | pill drops, headline scales in, subline rises |
| 2 | 3.0–7.0s | Stats | 1,50,000+ Students · 90+ Courses · 59,000+ Video Lectures · 6,700+ Mock Tests | four cards stagger in, numbers count up |
| 3 | 7.0–11.0s | Courses | NORCET · AIIMS · ESIC · CHO · DSSSB · RUHS · State Exams chips | chips pop in one by one |
| 4 | 11.0–15.0s | Features | HD Video Lectures · Digital Notes · NORCET Focused · Live Doubt Sessions | 2×2 feature cards slide up |
| 5 | 15.0–19.0s | Practice | Analytics bar chart + leaderboard + weekly streak calendar | panels slide in, bars grow, streak days fill |
| 6 | 19.0–23.0s | Referral | Referral code field, copy link, “+1 week premium & ads-free study” reward | code types in, button press, reward banner pops |
| 7 | 23.0–26.0s | Push alerts | Bell + “New batch alert” / “Exam reminder” notifications | bell rings, notifications slide in |
| 8 | 26.0–30.0s | Outro | `tncc.sunlo.xyz`, “Study. Practice. Get rewarded.”, premium badge, CTA | underline sweep, premium badge + CTA stamp |

Durations sum to 30.0s. Cuts at 3 / 7 / 11 / 15 / 19 / 23 / 26 on the 120 BPM grid.

## Music
One piece at 120 BPM: kick + hats, warm bass, light pluck melody, tick/whoosh on every cut, fade in/out.

## Share caption
> TNC Nursing is the all-in-one prep platform for nursing exams: 90+ courses, 59,000+ video lectures, 6,700+ mock tests, analytics, leaderboards, streaks, a referral program and push reminders — all at tncc.sunlo.xyz.

## Build notes
- Source copy from the real HomePage (`artifacts/tnc-web/src/pages/home.tsx`); no invented claims.
- Placeholder names/scores only; never real user data.
- 1920×1080 headless-browser capture, per-frame pure function of time, ffmpeg H.264 + AAC, poster `brag.jpg`.
- Deliver: `brag.mp4`, `brag.jpg`, `share-copy.txt`.
