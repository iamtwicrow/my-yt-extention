# TubeDiscipline 2.8.1 – source

Firefox extension that hides YouTube distractions, with Groups, Presets, daily budgets and a timeline.
This folder is the complete source. Nothing here needs `npm install`.

## Build the extension

You need [Node.js](https://nodejs.org) 18 or newer. Then, in this folder:

| You use | Command |
|---|---|
| Windows | double-click **`build.bat`** (or `node build.js`) |
| macOS / Linux | `./build.sh` (or `node build.js`) |
| npm | `npm run build` |

The result is **`tubediscipline-2.8.1.xpi`**, written right here in the source folder.
The build first checks `defaults.js` and the manifest (and tells you in plain words what is wrong),
then packs only the extension files (the README, tests and build tools are left out), then reads the
`.xpi` back and verifies every file. `node build.js --check` runs the checks without writing anything.

**Installing the .xpi.** Release Firefox only installs *signed* add-ons. Pick one:
- *Publish:* upload the `.xpi` at <https://addons.mozilla.org/developers/> (free). Mozilla signs it. Choose "On your own" to get a signed `.xpi` you share yourself, or "On this site" to list it on addons.mozilla.org.
- *Test quickly:* `about:debugging` → This Firefox → Load Temporary Add-on → pick `manifest.json`.
- *Firefox Developer Edition / Nightly:* set `xpinstall.signatures.required` to `false` in `about:config` and open the `.xpi`.

Before publishing a new version, raise `"version"` in `manifest.json` (AMO refuses a version it already has).

## Change the add-on's defaults – `defaults.js`

Everything a fresh install starts with, and what **Restore add-on defaults** brings back, is in one file:
`defaults.js` – text size, time format, daily reset time, the restriction lock, every preset (which YouTube
things it hides), every group (which presets, optional daily budget), optional timeline schedules and
optional reminders and the starting group. It is commented, and the full list of valid option names is at the bottom.

Two ways to make it yours:

1. **Edit it by hand.** Add or remove option names in a preset's `on` list, rename things, add a group. Run the build; mistakes are reported with the preset or group they are in.
2. **Export your own setup** (easiest): set the extension up the way you like it → Control Panel → **Setups** → **Export as add-on defaults** (on a saved setup), or *Export current settings as add-on defaults*. It downloads a finished `defaults.js`. Replace the one in this folder, run the build, and your setup is now what everyone who installs your version starts with.

Keep the `id` values stable once you have published: they let "Restore defaults" reconnect with people's usage history.

## Reminders (2.4, reorganised in 2.5)

There is no Reminders page any more. Two places instead:

- **One-time reminder: toolbar popup → Add reminder.** Write the message, pick a date and time (or press *In 10 min / 30 min / 1 hour / 2 hours*), press *Set reminder*. It is saved at once, with no *Save changes* step, and listed under *Upcoming reminders* in the popup, where the **×** deletes it. Adding one never needs the password; deleting one does when password protection is on. A finished reminder is tidied away the next time you add one.
- **Repeating reminders: Control Panel → Timeline.** Reminders belong to **groups**. Drag on a group's row to draw when it should speak, then set **Type** to *Reminder* (the editor's Type switch is *Block / Allow / Reminder*; changing it keeps the groups, days and hours). The reminder is drawn in the row of each group it belongs to, so every group can have its own. It only speaks while one of its groups is the active group; a reminder with no group ticked (and every reminder from before 2.5) speaks for all groups. Saved with *Save changes*. A reminder is either:
  - **Every few minutes** – a message every *N* minutes (1–1440, quick picks 15/20/25/30/45/60) on chosen days, either all day or between the two times you drew. Counting starts at the start of those hours: 09:00–17:00 every 25 min gives 09:25, 09:50, 10:15 … *Only while YouTube is in use* skips a message that falls due while no YouTube video is playing and no YouTube page was used recently.
  - **At one time of day** – a message at a time you pick on chosen days (e.g. every weekday at 21:30); drawn as a small marker you can drag.

If a group is deleted, reminders keep only the groups that still exist (none left = every group).

How they are shown: always as a banner on open YouTube pages (it waits until you look at the tab, and also shows in fullscreen). To also get a system notification, press **Allow** in the popup's reminder form or **Allow desktop notifications** under Control Panel → **Settings**; this asks for the optional `notifications` permission, so nobody who doesn't use it is asked for it. **Test** (Timeline page) shows a repeating reminder right away.

Timing: a reminder never fires for a moment that passed before it was saved. If Firefox was closed when a reminder was due, a one-time reminder is still shown (marked "Was due at …"); a repeating one that is more than 3 minutes late is skipped. Reminders never block or unlock anything, so the restriction lock doesn't apply to them.

Reminders are part of saved setups, Export / Import (a separate *Reminders* choice when importing) and `defaults.js` (`reminders: []`, with an example in the comments). *Restore add-on defaults* replaces them with the ones in `defaults.js` (none by default). The toolbar popup and Overview show the next reminder.

## Saved setups (new in 2.3)

Control Panel → **Setups**. A setup is a named snapshot of the whole saved configuration: presets, groups, budgets, timeline, reminders, reset time, lock, text size, time format. Not included: usage history, the password, and which group/preset is active at this moment.

- **Several people on one PC:** save your setup, then **Make a copy…** for each person, **Use** it, adjust the pages, press *Save changes*, and on Setups press **Update “name”**. Each copy has its own internal ids, so it counts its own daily time.
- **Switching:** Setups page, or the **Setup** menu in the toolbar popup. The extension can't tell who is at the keyboard, so people switch themselves. Turn on *Password protection* (Security page) so nobody can switch to a looser setup: switching setups always needs the password when protection is on.
- **Your own default:** *Set as my default* on a setup. Settings → **Restore my default (name)** then goes back to it; **Restore add-on defaults** still brings back what `defaults.js` ships.
- **A copy for your brother:** *Make a copy…* on your setup, name it, *Use* it, change what you want, *Update*. Your own setup is untouched.
- Using a setup follows the same rules as any configuration change: it is refused while a group is restricted and it would unlock it. Usage history is always kept.
- Setups live in the browser's extension storage. To move them to another computer, use **Export / Import** on that setup (Use it first, then Export).

## Toolbar icon health bar (new in 2.6)

The logo is round: a dark disc with a play button and a ring around its edge. When the **active group has a daily time budget**, the ring is the health bar: it is full at the start of the day and drains as you watch (it shrinks back towards the top of the icon). Its colour runs smoothly from **green** (plenty of time) through yellow and orange to **red** (almost out). When the budget is used up only a dark red track is left (this only happens while a timeline *Allow* rule keeps the group usable; otherwise the add-on moves to the destination group).

- Hover the icon to read it in words, e.g. *TubeDiscipline · Casual Use: 23 min left of 1 h*.
- Groups **without** a budget show the normal logo: a full BLUE ring, a colour the green-to-red health bar never uses, so you can tell at a glance whether the active group has a time limit. When a budget runs out and the add-on moves to the destination group, the icon follows.
- It updates by itself (every time a YouTube tab reports activity, at the daily reset time, and when you edit a budget). Nothing to set up. Code: `icon_meter.js`, which also draws the PNG files in `icons/` (`draw(ctx, size)` with no other arguments is the plain logo); tests are at the end of `test/run.js`.

## Tests

`npm test` (or `node --test test/run.js`) checks the defaults, setups, reminders, the defaults exporter, backup export/import and the build.

## What changed in 2.8.1

- The three notification options are now clearly separated, mildest first:
  - **Hide Notification Bell Icon** (advanced) hides only the bell picture and its red count. The button keeps its place and still opens the notification list when you click it. (Before, it removed the whole button.)
  - **Hide Notification Button** (formerly "Hide Notification Bell") removes the whole bell button.
  - **Block Notifications** removes the button and its menu and also stops YouTube's notification banners and desktop notification prompts.
- The Notifications section tooltip explains the three levels.

## What changed in 2.8.0

- The status card (toolbar popup and Overview) now shows the **percentage of the daily budget left** next to the time left, for example "1h 12m left (60%)".
- New preset setting **Always Open In Theater Mode** (Video page section). Each video opens in Theater mode once; you can still switch back for that video. It presses YouTube's own Theater button, so it does nothing in narrow windows where YouTube has no Theater mode.

## What changed in 2.7.1

- **Square corners** now works like a user style: the rule is a stylesheet (`square_corners.css`) that the browser injects itself, so a site's Content-Security-Policy cannot block it, and it is written with enough specificity to beat a site's own rounded-corner rules. `square_corners.js` only switches it on with one attribute on `<html>`.
- The YouTube search bar stays square when "Hide Search Bar Icon" is on (that option used to round the bar's right side on purpose; Square corners now overrides it).
- Choosing "All websites" asks Firefox for the access it needs right away, and Settings shows an "Allow all websites" button while it is still missing.

## What changed in 2.7.0

- New **Square corners** choice in Settings (Off / YouTube only / All websites). It removes every rounded corner with `border-radius: 0` and applies right after saving. It is a general setting, not part of a preset, and it is included in Export / Import.
- Because "All websites" has to run on every page, the add-on now asks for access to all websites (`*://*/*`) and has a tiny content script, `square_corners.js`, that only reads this one setting and adds one style rule. Nothing is collected or sent anywhere.

## What changed in 2.6.9

- Every preset setting now has an (i) tooltip saying what it hides and what stays. Tooltips across the Control Panel use the same wording style, and the advanced ones no longer describe the old checkbox behaviour. Daily budget and "When it runs out, switch to" on the Groups page have tooltips too.

## What changed in 2.6.8

- Preset settings are consistent: every option reads "Hide ..." and a checked box always means the element is hidden. Advanced options used to be worded without "Hide" and worked the other way round. Saved presets are unaffected.

## What changed in 2.6.7

- The time-left ring now has **100 steps** (1 % each) instead of 48, so the icon and its colour change much more smoothly as the budget drains.

## What changed in 2.6.6

- The "plenty of time" green of the health bar is now the soft green of the Control Panel (`#6fcf7f`) instead of a bright green.

## What changed in 2.6.5

- Groups without a time limit now show a **blue**, full ring, so they can't be mistaken for the green-to-red health bar of a group with a limit.

## What changed in 2.6.4

- Softer icon colours (lower saturation) so the toolbar icon is less eye-catching.

## What changed in 2.6.3

- The logo is now a circle (no square tile around it). The health-bar ring sits on the edge and changes colour smoothly from green to red as the time runs out.

## What changed in 2.6.2

- The health bar is now the logo's own red ring (it drains) instead of a separate bar under the play button.

## What changed in 2.6.1

- Switching on a group's **Limit to** now picks a destination group for you (a group without its own limit if there is one), so saving no longer fails with "Choose a destination group". You can still change it in *When it runs out, switch to*.

## What changed in 2.6

- **Toolbar icon health bar**: for groups with a daily budget the logo's ring drains as the budget is used (see above).
- New logo: a play button inside a focus ring (replaces the old hook icon), made round in 2.6.3.

## What changed in 2.5

- New **Add reminder** button in the toolbar popup: a quick one-time reminder (message, date, time, or *In 10 min* etc.), saved immediately, with a list of upcoming ones you can delete.
- The **Reminders** page is gone. The **Timeline** page is simpler: no *New schedule* / *New reminder* buttons, you just drag on a row and choose the **Type** (Block / Allow / Reminder). Reminders live in the groups' rows (each reminder belongs to one or more groups and only speaks while one of them is active). One compact list under the chart. The desktop-notification switch moved to **Settings**.
- New engine operations `addReminder` / `deleteReminder` (adding needs no password; deleting does).
- Existing reminders keep working. One-time ones are shown and deleted from the popup; repeating ones are on the Timeline page.

## What changed in 2.4

- New **Reminders** page: reminders at a set time and repeating messages every N minutes (`engine.js` decides when they are due, `background.js` shows them, new content script `reminder_toast.js` draws the banner on YouTube).
- Optional `notifications` permission (only requested when you press *Allow desktop notifications*).
- Reminders in setups, backups (`reminders` list; files from 2.3 still import) and `defaults.js`.
- Next reminder shown in the popup and on Overview; a pointer to Reminders on the Timeline page.

## What changed in 2.3

- New `defaults.js` (factory defaults moved out of `engine.js`; same values as 2.2).
- New **Setups** page, popup **Setup** menu, **Restore my default**.
- New `build.js` / `build.bat` / `build.sh`, tests, this README.
- Loading order: `defaults.js` now comes before `engine.js` (manifest, `sync_rulesets.js`, `popup.html`, `options.html`).
