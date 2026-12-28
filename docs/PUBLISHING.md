# Publishing the nottee extension

How to get the browser extension into the Chrome Web Store and signed by
Mozilla, so a browser installs it with one click instead of "Load unpacked".
Written on 24 December 2026 from the stores' own documentation (links at the
end). The accounts, the fee and the submit buttons are the owner's. State on
28 December 2026: submitted to addons.mozilla.org as a public listing, waiting
for Mozilla; **live in the Chrome Web Store** with version 1.4.2
(<https://chromewebstore.google.com/detail/blobjoldhbdfnabdhljghmmimnhnkglk>). The sections below are the plan as it was written.

## What publishing gives

| Browser | Today | After publishing |
| --- | --- | --- |
| Chrome, Brave | Developer mode, Load unpacked, pick the folder | One click on "Add to Chrome" on the store page. Brave installs from the Chrome Web Store too. |
| Edge | The same three steps | Edge can install from the Chrome Web Store after allowing other stores once. Its own store is a separate submission: see "Microsoft Edge Add-ons" below. |
| Firefox | A temporary add-on that Firefox forgets when it closes | A signed file that stays installed. One click on "Add". |

Updates also arrive by themselves from the stores.

## The two routes

**Chrome Web Store, visibility "Unlisted".** The extension gets a store page
that only people with the link can find. It goes through the same review as a
public one. This suits nottee: the extension is useless without the nottee
hub on the same computer, so a public listing would mostly confuse people.

**Firefox, "On your own" (self-distribution).** Mozilla signs the file and
you get it back as an `.xpi`; it is not shown on addons.mozilla.org. The
check is automatic and the signed file is normally ready within 24 hours.
nottee's installer can then carry that file.

## What the owner has to do

### Chrome Web Store

1. Sign in at <https://chrome.google.com/webstore/devconsole> with the Google
   account that should own the extension. The developer email cannot be
   changed later.
2. Accept the developer agreement and pay the one-time registration fee
   (5 US dollars according to Google's help pages; the registration page does
   not state the amount).
3. "New item", upload `extension\dist\nottee-chromium-<version>.zip`.
4. Fill in the store listing and the Privacy practices tab with the texts
   below. At least one screenshot is required, 1280x800 or 640x400 pixels.
5. Under Distribution choose **Unlisted**.
6. Submit for review. Google says most reviews finish within a few days and
   can take up to a few weeks; a new developer and a new extension are both
   looked at more closely.
7. Note the extension id (32 letters) and the store link. Give both to
   whoever builds the next nottee version.

### Firefox

1. Sign in at <https://addons.mozilla.org/developers/> with a Mozilla
   account. No fee is mentioned in Mozilla's documentation.
2. "Submit a New Add-on", choose **On your own**.
3. Upload `extension\dist\nottee-firefox-<version>.zip`. The page validates
   it at once.
4. When the email about the signature arrives, download the signed `.xpi`
   from the version page.
5. Install it in Firefox: Add-ons and themes, the cog, "Install Add-on From
   File". Keep the `.xpi`; the installer can ship it.

## Changes made to the extension for publishing

Made on 24 December 2026 in extension version 1.2.0; the packages in
`extension\dist` contain them.

| Change | Why |
| --- | --- |
| The hub address is accepted only when it is `http://127.0.0.1` or `http://localhost` (any port). Anything else is refused with a message, and an address on another machine stored by an older version is not used. | The privacy text below says captions go only to the hub on the same computer. |
| Firefox: `strict_min_version` raised from 121 to 140. | Mozilla requires new extensions to declare the data they send (`data_collection_permissions`, already in the manifest). Firefox shows that consent itself from version 140. |
| New description in both manifests. | The old one described captions only. |
| The captions shortcut is pressed only while the captions button is found and says "off". If the button cannot be found, nothing is pressed and a note asks the user. | Finding X4 in `docs/REVIEW-2026-12-24.md`: the extension could toggle captions repeatedly when it could not read their state. |
| Version 1.2.0. | Every upload needs a higher version than the last. |

Checked with `npm run test:e2e` (a real Chromium with the extension, a test
hub and the simulated Meet page): all 12 checks pass, including two new ones
for the hub address and for a page without a captions button. Not checked: a
real Meet call, Firefox, and either store's own validation.

### Version 1.3.0 (25 December 2026): pairing

The extension is paired with the nottee on the computer once: nottee's
Setup page shows a code, the user pastes it into the popup. After that the
extension signs every meeting it hands over, and hands meetings only to the
nottee it was paired with (that nottee must prove it holds the same key).
Until it is paired, meetings stay in the browser, the popup, the toolbar
badge and a note in the Meet tab say so, and nothing is recorded.

- No new permission. The key is kept in the extension's own storage
  (`chrome.storage.local`) and never leaves the computer.
- The store texts below stay true as they are: captions still go only to
  the nottee app on the same computer. A reviewer who tries the extension
  without the app sees "nottee is not running".
- Checked with `npm run test:e2e`: 14 checks, including a wrong code being
  refused and a real pairing through the popup.

### Version 1.4.0 (27 December 2026): connected with one click

The browser starts nottee's connector (`connector/`, "native messaging"),
nottee asks "Connect Chrome to nottee?", and the yes gives the extension its
key. The code of version 1.3.0 stays for a nottee without an installer.

- **New permission `nativeMessaging`.** Its justification and a sentence in
  the privacy policy are in the texts below.
- **The extension's id counts now.** The browser starts the connector only
  for the ids in `connector/chromium.json` and `connector/firefox.json`. The
  unpacked Chromium copy has a fixed id through `key` in its manifest;
  `npm run pack:ext` leaves `key` out of the store package. **The Chrome Web
  Store gives its own id, and so does the Edge store:** add each to
  `allowed_origins` in `connector/chromium.json` and release a nottee with
  it before the listing goes live. Better: once the store shows the item's
  public key, put that in `key`, so both copies have one id.
  **Done for Chrome in 1.9.2:** the owner made the item on 28 December 2026, its
  id is `blobjoldhbdfnabdhljghmmimnhnkglk`. nottee takes both ids. Submit the item for
  review only after 1.9.2 is published. Not checked: the store's own copy with
  nottee.
- **The Firefox id must not change any more** once a nottee with a
  connector is out, or both have to be listed.
- Checked with `npm run test:e2e` in Chromium and in Edge 159 (16 checks).
  In Firefox 162 a script checked the question, "Not now", the yes, and one
  meeting on the simulated page (10 checks). Not checked: Brave, the owner's
  own Chrome.

### Version 1.4.1 (27 December 2026): all data types declared for Firefox

Mozilla's rules want the data named in the manifest exactly, and count what
goes to a program on the same computer. `data_collection_permissions` named
`websiteContent` only. It now names three types:

- `personalCommunications`: Mozilla's examples include "conference calls",
  and the captions are what people say in one.
- `personallyIdentifyingInfo`: Mozilla's examples include a name, and the
  extension reads the speakers' names and the owner's own.
- `websiteContent`: the meeting's title and address.

Firefox shows these when the extension is added. Keep the list true when the
extension reads something new.

**For the next version of the extension:** its popup and two messages say
"open Setup" or "Setup page" for the pairing code. Since nottee 1.9.0 the code
is in Settings, under Connections. Only people without the connector see that.

### Firefox 142 (27 December 2026)

The upload page of addons.mozilla.org accepted version 1.3.0 with no errors
and one warning: `strict_min_version` was 140, and Firefox for Android knows
`data_collection_permissions` only from version 142. The extension is not
offered on Android (the manifest has no `gecko_android`), so the warning did
no harm. `strict_min_version` is now 142, which clears it. Firefox 140 and
141 on the desktop can no longer install the extension. Nothing else changed.

### Version 1.4.2 (27 December 2026): a new Firefox id

The add-on id is `nottee-note-maker@nikz.in` (a name on the owner's domain, not
a mailbox). The id before it, `nottee@nottee.local`, is lost: a partial submission under
it was deleted on addons.mozilla.org, and Mozilla never takes the id of a
deleted add-on again ("Duplicate add-on ID found"), also not from the same
developer. **So never delete a submission there:** upload a new version to it.
nottee 1.8.1 or newer is needed, because the connector lets in only the id in
`connector/firefox.json`; name that version in the notes to the reviewer.

**Submitted to addons.mozilla.org by the owner on 27 December 2026,** as a
public listing. Not published yet: Mozilla sends an email, within 24 hours or
later when a person reviews it. Its address is
<https://addons.mozilla.org/firefox/addon/nottee/>, which nottee, the README,
the guide and the website name since 1.9.0, with a note that Mozilla is still
reviewing it. Once it is out, take that note away (README, the guide, the
website's front page, `addExtension()` in `server/public/app.js`).

## Microsoft Edge Add-ons

Written on 28 December 2026 from Microsoft's pages (links at the end). The owner
made the draft that day; its id is `obooobmhjaajmhdkjkeagghkmfmphbdp` ("CRX ID" on the
page "Extension overview"), and nottee takes it since 2.0.1. Publish the draft
only after nottee 2.0.1 is out (it is, since 28 December 2026).
**Submitted by the owner on 28 December 2026** (version 1.4.2), in review.
Never delete the item: a new one could get another id. Once it is live, name its
address in the README, the guide and nottee, and try it with an installed nottee. The package is the one for the Chrome Web Store,
`extension\dist\nottee-chromium-<version>.zip`.

**The order matters.** Edge starts nottee's connector only for an extension
whose id is in `connector/chromium.json`, and the store's id is known only
after the item exists:

1. Join the Microsoft Edge program in Partner Center (Account settings,
   Programs, Microsoft Edge, "Get started"). No registration fee. An account for
   Windows apps is not enough by itself.
2. Edge workspace, "Create new extension", upload the package. Do not publish.
3. Add the id Partner Center shows for the extension to `connector/chromium.json`
   and to the hub test, and release a nottee with it.
4. Fill in the form, name that nottee version in the notes, and publish.
   Microsoft says that the check takes up to seven business days.

**Form entries.** Texts not named here are those for the Chrome Web Store below.

| Page | Entry |
| --- | --- |
| Availability | Public, all markets |
| Properties | Website `https://nottee.nikz.in/`, support `https://github.com/nikhiljohn10/nottee/issues`, no mature content |
| Privacy | Single purpose, justifications and data usage as below; remote code: No; policy `https://nottee.nikz.in/guide/privacy.html#policy` |
| Store listing | The detailed description; name and short description come from the manifest |
| Logo | `extension/store/edge-logo-300.png` (300x300) |
| Tiles | `chrome-tile-small.png` (440x280), `chrome-tile-marquee.png` (1400x560) |
| Screenshots | `chrome-1-transcript.png`, `chrome-2-popup.png`, `chrome-3-speakers.png` (1280x800) |
| Search terms | google meet transcript, meet captions, meeting transcription, meeting notes, meeting minutes, local transcripts, offline transcription |

At most 7 search terms, 30 characters each and 21 words together.

**Notes for certification:**

> The extension needs the free nottee app on the same Windows PC. No login is
> needed for nottee.
>
> 1. Install nottee 2.0.1 or later: https://github.com/nikhiljohn10/nottee/releases
> 2. Start nottee, then click the nottee button in Edge.
> 3. nottee asks "Connect Edge to nottee?". Press Connect.
> 4. Join any Google Meet call. The tab shows "nottee is capturing", and the
>    captions appear in the nottee window.
>
> nottee's recording engine is not needed for this test. Without the app, the
> captions stay in the browser and are handed over later.

## Texts for the Chrome Web Store

**Name:** nottee: Google Meet transcripts

**Short description (132 characters at most):**
Keeps your Google Meet captions on your own computer, through the nottee app.
Nothing is sent to a server.

**Detailed description:**

> nottee keeps transcripts of your Google Meet calls on your own computer.
>
> This extension is one half of it. It needs the nottee app for Windows,
> which runs on the same computer. Without that app the extension does
> nothing useful.
>
> What the extension does:
> - notices when you join and leave a Google Meet call,
> - switches Meet's live captions on,
> - reads the captions Meet shows, with the speaker names, and
> - hands them to the nottee app on the same computer (address 127.0.0.1).
>
> What the nottee app does: while you are in the call it records the sound of
> the call on your computer and writes the transcript there. Tell the people
> you meet with; in many places the law requires it.
>
> What the extension does not do: it sends nothing to any server, it has no
> account, no analytics and no advertising, and it does not record audio
> itself. If the nottee app is not running, the captions wait in the browser
> and are handed over later.
>
> The nottee app is free and open source:
> https://github.com/nikhiljohn10/nottee/releases
>
> A small note in the Meet tab shows whenever nottee is capturing.

**Category:** Workflow & Planning (or Tools).

**Pictures** (in `extension/store/`, simulated meetings with made-up names):
`chrome-1-transcript.png`, `chrome-2-popup.png`, `chrome-3-speakers.png`
(1280x800), `chrome-tile-small.png` (440x280), `chrome-tile-marquee.png`
(1400x560).

**Homepage:** https://nottee.nikz.in/ **Support:**
https://github.com/nikhiljohn10/nottee/issues

**Single purpose:**
Hand the live captions of the user's own Google Meet calls to the nottee app
running on the same computer, so a transcript is kept locally.

**Permission justifications:**

| Permission | Justification |
| --- | --- |
| `storage` | Keeps the captions of a meeting in the browser until the nottee app on the same computer has received them, a copy of the 40 most recent meetings, and the extension's three settings. |
| `unlimitedStorage` | A long meeting, or several meetings while the nottee app is not running, can exceed the default storage limit. Nothing would be lost silently. |
| `alarms` | Retries the hand-over to the nottee app once a minute when the app was not running. A service worker cannot keep its own timer. |
| `nativeMessaging` | Connects the extension with the nottee app once: the app asks the user for a yes and gives the extension the key it signs its hand-overs with. Only the program registered as `in.nikz.nottee` is used. No captions go this way. |
| Host `https://meet.google.com/*` | The content script reads the live captions and the join and leave state on Google Meet pages. It runs nowhere else. |
| Host `http://127.0.0.1/*`, `http://localhost/*` | The nottee app listens on this computer only. The extension sends the captions there and nowhere else. |

**Remote code:** No. All code is in the package; nothing is loaded from the
network and there is no `eval`.

**Data usage:** tick "Personally identifiable information" (the names of the
speakers), "Personal communications" (the captions are what people said in a
meeting) and "Website content", the same three as in the Firefox manifest. Certify all three statements: not
sold, not used for purposes unrelated to the single purpose, not used for
creditworthiness or lending.

**Notes for the reviewer (the "Test instructions" field):**

> The extension needs the nottee app on the same computer. To test: install
> nottee for Windows from https://github.com/nikhiljohn10/nottee/releases, start it, press Connect
> when nottee asks "Connect Chrome to nottee?", then join any
> Google Meet call. A note "nottee is capturing" appears in the tab and the
> captions appear in the nottee window. Without the app the popup shows that
> the app was not found and captions are kept in the browser.

A place to download the installer is needed for that note. A reviewer who
cannot run nottee may reject the extension as not working.

## Privacy policy

The Chrome Web Store requires a link to a privacy policy for an extension
that handles user data. It must be on a public web page. Draft:

> **nottee privacy policy**
>
> nottee is a program that runs on your own computer. The nottee browser
> extension reads the live captions that Google Meet shows during your calls,
> together with the names Meet shows for the speakers and for you, the
> meeting's title and address, and its start and end time.
>
> The extension sends this to one place only: the nottee app running on the
> same computer, at the address 127.0.0.1. It is stored there in a folder you
> choose. It is also kept in the browser's storage for the extension: always
> until the app has received it, and after that for the 40 most recent
> meetings.
>
> Before you connect the two, the extension uses the browser's own channel to
> programs on your computer to ask the nottee app for your confirmation. It
> tells the app which browser asks, and nothing about your meetings.
>
> Nothing is sent to the author of nottee or to anyone else. There are no
> accounts, no analytics, no advertising and no tracking. The author cannot
> see your meetings.
>
> If you switch on the optional Google Drive upload in the nottee app, the
> app (not the extension) uploads transcripts to your own Google Drive, using
> access you grant and can withdraw in your Google account.
>
> To delete your data, delete the meetings in the nottee window and empty the
> folder "trash" in your nottee data folder, or remove the whole data folder.
> Removing the extension deletes what it kept in the browser.
>
> The people you meet with should know that the call is being transcribed.
> Telling them is your responsibility and, in many places, the law.
>
> Questions about this policy: open an issue at
> github.com/nikhiljohn10/nottee/issues.

## Still needed from the owner

- A public web page for the privacy policy. **Written:** the website in
  `docs/` has it at `guide/privacy.html#policy`. Once GitHub Pages is
  switched on for the repository (Settings, Pages, "Deploy from a branch",
  branch `main`, folder `/docs`, custom domain `nottee.nikz.in`) its address is
  `https://nottee.nikz.in/guide/privacy.html#policy`.
- A public place to download the installer (for the reviewer and for the
  store description). **Done:** the repository's Releases page, filled by the
  release workflow when a version tag is pushed.
- **The page on addons.mozilla.org** (2400x1800 pixels, simulated meetings with
  made-up names): `extension/store/firefox-1-transcript.png`,
  `firefox-2-popup.png` and `firefox-3-speakers.png`; icon
  `extension/src/icons/icon-128.png`; tag `google`; homepage
  `https://nottee.nikz.in/`; no contributions address.
- At least one screenshot of 1280x800 pixels. **Made:**
  `extension/store/screenshot-1280x800.png`, the nottee window with a
  simulated meeting (Windows' built-in voices, made-up names). No real
  meeting content.
- The decision whether the listing is Unlisted (recommended) or Public.

## After the stores have accepted it

These are not built. They need the extension id and the signed file.

- **Settings, Connections:** the button for Chrome and Brave opens the store page
  instead of the extensions page. One click on "Add to Chrome" installs it.
  No administrator rights.
- **Firefox:** the installer ships the signed `.xpi` and the button opens it
  in Firefox. One click on "Add".
- **No click at all (Chrome):** an installer step with administrator rights
  can write the extension id under
  `HKEY_LOCAL_MACHINE\Software\Wow6432Node\Google\Chrome\Extensions` with the
  store's update address. Chrome then installs it at its next start and asks
  the user once to enable it. This is the part that needs elevated rights.
- **No click at all (Firefox):** Firefox's `ExtensionSettings` policy can
  install an add-on from a file. Whether it can be set for one user without
  administrator rights was not confirmed from Mozilla's documentation.
- **The hub** accepts meetings only from an extension that was paired with
  it (since version 1.5.0 of nottee), so it no longer matters which
  extension id asks.

## Sources

- Chrome Web Store: [register](https://developer.chrome.com/docs/webstore/register),
  [distribution and visibility](https://developer.chrome.com/docs/webstore/cws-dashboard-distribution),
  [privacy practices tab](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy),
  [images](https://developer.chrome.com/docs/webstore/images),
  [review process](https://developer.chrome.com/docs/webstore/review-process),
  [privacy policy rules](https://developer.chrome.com/docs/webstore/program-policies/privacy),
  [installing from the registry](https://developer.chrome.com/docs/extensions/how-to/distribute/install-extensions)
- Microsoft Edge: [publishing](https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/publish-extension),
  [developer account](https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/create-dev-account),
  [porting from Chrome](https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/port-chrome-extension)
- Chrome 137 and `--load-extension`:
  [announcement](https://groups.google.com/a/chromium.org/g/chromium-extensions/c/1-g8EFx2BBY)
- Firefox: [signing and distribution](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/),
  [submitting an add-on](https://extensionworkshop.com/documentation/publish/submitting-an-add-on/),
  [installing a self-distributed add-on](https://extensionworkshop.com/documentation/publish/install-self-distributed/),
  [data consent declaration](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/),
  [policy templates](https://mozilla.github.io/policy-templates/)
