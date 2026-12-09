# State Strip Card

[![HACS Custom][hacs-badge]][hacs]
[![GitHub release][release-badge]][releases]
[![License][license-badge]](LICENSE)

A Home Assistant dashboard card that shows what one entity has been doing lately as a single bar, and adds
up the time: how long the boiler ran today, how often the front door was open, what the washing machine
did this afternoon.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/all-dark.png">
  <img src="images/all-light.png" alt="Three cards: heating over 12 hours, a front door over 24 hours, and a washing machine coloured by state with a legend" width="472">
</picture>

I wrote it because the history bar on my dashboard kept freezing. The page stays open for days, and
after a while the bar stopped moving until someone reloaded it. So I wrote one that keeps reading the
history whatever the browser does. It's small on purpose: one entity per card.

[![Open your Home Assistant instance and open this repository in HACS.][my-badge]][my-link]

## Installation

### HACS

1. Click the button above, or in HACS go to the three-dot menu, *Custom repositories*, and add
   `https://github.com/DevilRange/state-strip-card` as a *Dashboard*.
2. Download **State Strip Card** and reload the browser when HACS asks.

### Manual

Copy `dist/state-strip-card.js` to `config/www/`, then add `/local/state-strip-card.js` as a *JavaScript
module* under *Settings → Dashboards → three-dot menu → Resources*, and reload the browser.

## Using it

Pick **State Strip Card** in the card picker and choose an entity. Everything below can be set in the visual
editor. In YAML, a boiler looks like this:

```yaml
type: custom:state-strip-card
entity: sensor.boiler_state
title: Heating
hours: 12
active_states:
  - heating
icon: mdi:radiator
active_icon: mdi:fire
```

Tap the header to open the entity's more-info dialog. Hover over the bar, or touch it, to see what a stretch
was and when it started and ended.

### Slim

For a tight dashboard there is a one-row version, just the bar, the time labels and the total:

```yaml
type: custom:state-strip-card
entity: switch.pump
layout: slim
hours: 168
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/slim-dark.png">
  <img src="images/slim-light.png" alt="The slim layout: one row with a week of a pump's on and off times and the total" width="472">
</picture>

### More than two states

By default the card uses two colours, active and not. For something that moves through several states, set
`color_by: state`:

```yaml
type: custom:state-strip-card
entity: sensor.washing_machine_program
color_by: state
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/states-dark.png">
  <img src="images/states-light.png" alt="A washing machine and a person coloured by state, each with a legend of the time per state" width="472">
</picture>

Now every state has its own colour and a legend under the bar says how long each one lasted. Same for a
robot vacuum, a person or an `input_select` with house modes.

Resting states (`off`, `idle`, `docked`, `not_home`, `closed` and the like) are grey and error states are
red. The rest get one of seven colours picked from the state's name, so
washing is usually the same colour tomorrow. It can move when two names want the same colour, and
`state_colors` pins it if that bothers you. `active_color` and `inactive_color` aren't used in this mode.

The big number counts everything that isn't resting or an error. If that's not what you want, list the
`active_states` yourself.

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `entity` | required | The entity to show. Works best with states that are words, not numbers. |
| `layout` | `full` | `full` has the icon, title, state and total above the bar. `slim` is the bar in one row. |
| `title` | entity name | Title in the full layout. |
| `hours` | `12` | How far back the bar goes, from 1 to 720 (30 days). |
| `refresh` | `60` | Seconds between history reads, at least 10. |
| `active_states` | `on`, `heating`, `cooling`, `open`, `home`, `playing`, `running`, `active` | The states that are highlighted and added up. These are the raw states (`on`), not the translated ones ("Open"). |
| `color_by` | `activity` | `activity` for two colours, `state` for a colour per state. |
| `active_color` | `#FF9800` | Hex, any CSS colour, or a Home Assistant colour name like `deep-orange`. |
| `inactive_color` | `#4B9EFF` | Colour of everything that isn't active. `off` is grey unless it's active. |
| `state_colors` | | Colour for a single state, for example `cooling: cyan`. Wins over the other colours. |
| `show_legend` | on with `color_by: state` | Time per state under the bar. In the slim layout it takes a second row. |
| `icon` | entity icon | Icon in the full layout. |
| `active_icon` | same as `icon` | Icon while the entity is active. |
| `bar_height` | `18` | In pixels, 6 to 48. |
| `show_axis` | `true` | Time labels under the bar. |
| `show_total` | `true` | Slim layout: the total next to the bar. |

`unavailable` and `unknown` are drawn hatched. Times follow the language, 12/24-hour setting and time zone
of your Home Assistant profile.

## How it stays up to date

- A state change is drawn as soon as Home Assistant reports it. No history read is needed for that.
- The history is read again every `refresh` seconds, and right away when the tab becomes visible, the window
  gets focus, the network comes back or the connection to Home Assistant is re-established.
- The bar is always drawn from the current time. A tablet that slept for an hour is correct again on its
  next tick.
- Home Assistant pokes every card whenever anything in the house changes. The card uses that as a second
  clock, so it keeps going even if the browser throttles or drops its timer.
- A request that gets no answer is dropped after 20 seconds. Failed reads are retried with growing pauses,
  up to five minutes.
- If it still can't show current data, it says so: "no update since 14:02", "history unavailable",
  "no recorded history" or "entity not found".

## Things worth knowing

- **The recorder decides how far back you can look.** Home Assistant keeps 10 days unless you changed
  `purge_keep_days`. If you ask for 30 days and there are only 10, the caption reads "since Nov 29 14:00"
  instead of "last 30 d", and the total covers that period. An entity that is excluded from the recorder
  shows "no recorded history".
- **A thermostat's state is its mode, not what it's doing.** A climate entity says `heat` all winter, even
  while the boiler is off. To see when it really heated, make a template sensor from its `hvac_action`
  attribute and show that. That's what the boiler example above is.
- **Numeric sensors are a poor fit.** A power sensor that reports a new value every few seconds won't slow
  the card down, but a bar of 412 W, 413 W, 409 W tells you nothing. Make a threshold or template binary
  sensor and show that instead.
- **Very short stretches.** Anything narrower than a pixel is merged for drawing. A single short run stays
  visible. Where on and off alternate faster than the bar can show, like a pump that cycles every hour on a
  30-day bar, that part is drawn fainter the less of the time it was on. Totals and tooltips always use
  the exact data.
- **Every card reads its own history**, once per `refresh`. A handful is nothing. If you put dozens on one
  view, raise `refresh`.
- **English only** for the card's own words ("last", "since", "active"). State names come translated from
  Home Assistant.
- I run it on Home Assistant 2026.11 and haven't tried anything older. `hacs.json` says 2024.11 because
  that's the release whose sections grid the card sizes itself for. If something is off on yours, open
  an issue.
- If you want several entities on one chart, or zooming, the built-in History graph card does that.

## Development

There is no build step, `dist/state-strip-card.js` is the source.

```bash
tests/run.sh    # runs tests/test.html in headless Chrome, no Node needed
```

`demo/index.html` shows the card with made-up data outside Home Assistant, and `demo/render.sh` makes the
pictures in this README from it. They use the colours of the default theme. In your dashboard the card
follows whatever theme you have.

MIT licensed, see [LICENSE](LICENSE).

[hacs]: https://hacs.xyz
[hacs-badge]: https://img.shields.io/badge/HACS-Custom-41BDF5.svg
[releases]: https://github.com/DevilRange/state-strip-card/releases
[release-badge]: https://img.shields.io/github/v/release/DevilRange/state-strip-card
[license-badge]: https://img.shields.io/github/license/DevilRange/state-strip-card
[my-badge]: https://my.home-assistant.io/badges/hacs_repository.svg
[my-link]: https://my.home-assistant.io/redirect/hacs_repository/?owner=DevilRange&repository=state-strip-card&category=plugin
