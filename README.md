# Buzzer

A party buzzer. Run it on a laptop, everyone buzzes in from their phone.
No accounts, no app store, no internet needed — just the same Wi-Fi.

```powershell
npm install
npm start
```

Then open **http://localhost:3000/host** on the laptop. It prints a room code
and a QR code; phones scan it (or type the code at the address the host screen
shows) and they're in.

---

## The latency problem, and what this does about it

The obvious way to build a buzzer is "first packet to reach the server wins."
That is the wrong answer, and badly so. Phone Wi-Fi round trips vary from about
10 ms to 80 ms, and they vary *per handset* — the phone across the room with
two bars loses to the one sitting next to the router every single time,
regardless of whose thumb moved first. At typical human reaction spreads
(50–150 ms between two people), network jitter is the same size as the thing
you are trying to measure. You would be running a Wi-Fi signal strength contest.

So instead:

1. **Each phone measures its offset from the host's clock.** On connect it
   fires a burst of NTP-style probes over the websocket — send `c0`, server
   stamps `s`, reply lands at `c1`, so `offset = s - (c0+c1)/2` and
   `rtt = c1 - c0`. One sample is unreliable because the trip is rarely
   symmetric, so it keeps the fastest round trips (least room to be lopsided)
   and takes their median, topping up every 8 seconds. On home Wi-Fi this
   settles within a few milliseconds.

2. **The press is timestamped on the phone,** as the very first statement of
   the handler, before any state check, sound, or network call.

3. **The server opens a short collection window** (default 300 ms) when the
   first buzz lands, then ranks everyone in that window by their *corrected
   press time*, not arrival order.

The phone plays its sound and shows its own feedback instantly off the local
press, so it feels like zero latency; the authoritative ranking settles a few
hundred milliseconds later and is usually the same, except when it matters.

When the collection window changes the answer, the host screen says so:
*"Order corrected: Alice's packet arrived late but the press was first."*

**Arming is scheduled, not broadcast.** "Go" is sent with a timestamp ~700 ms
in the future, and every phone opens on its own synced clock at that instant.
Without this, reaction times would include each phone's download jitter and
would not be comparable.

**Claimed times are clamped.** A press time can never be in the future, and
never earlier than `arrival - rtt/2 - 60 ms`. A tampered client cannot claim it
buzzed a second ago.

### Honest limits

- Sync is good to a few milliseconds, not zero. Two people within ~5 ms of each
  other are a coin flip, and no browser-based system can do better.
- `performance.now()` is deliberately coarsened by browsers (~100 µs, more with
  some privacy settings). Irrelevant at human reaction scale.
- The collection window costs a real delay before the *ranking* appears. The
  buzz itself is instant; set the window to 0 for first-packet-wins if you
  prefer raw speed to fairness.
- Phones that join mid-round are not retroactively synced; give a new joiner a
  few seconds before a question that matters.

---

## Running the night

| Key | Does |
|---|---|
| <kbd>Space</kbd> | Arm the buzzers / next question |
| <kbd>L</kbd> | Lock — nobody can buzz |
| <kbd>U</kbd> | Unlock — reopen for anyone who hasn't buzzed |
| <kbd>R</kbd> | Reset the current question |
| <kbd>Esc</kbd> | End a head-to-head |

The host screen shows the buzz order with each player's reaction time and how
far behind the leader they were, a live roster with connection dots and ping,
and `+1 / −1` scoring.

### Modes

**Solo** — everyone for themselves. Tested comfortably past 10 players; the
room cap is 80 phones.

**Teams** — a team buzzes as one unit: the first member in takes the team's
slot and their teammates are told who got there. Scores are per team. Players
pick their own team by default, or turn that off and assign from the host.
"Shuffle into *n* teams" splits everyone at random.

**Head to head** — pick exactly two players (or two teams, in team mode) and
start the duel. Everyone else's buzzer goes to WATCHING until you end it.

### Settings worth knowing

| Setting | Default | What it does |
|---|---|---|
| Fairness window | 300 ms | Collection window before ranking. 0 = first packet wins. |
| Arm lead-in | 700 ms | How far ahead "go" is scheduled, so all phones open together. |
| Question timer | off | Buzzers close on their own after *n* seconds. |
| Early buzz penalty | out for the question | Or a timed lockout, or nothing. |
| Stay open after first buzz | off | On, others can still buzz in behind the leader. |

---

## Sounds

Eight defaults — classic buzz, ding, honk, boing, air horn, beep, zap, siren —
are **synthesised in the browser**, not shipped as audio files. Nothing to
download, nothing to decode at the worst possible moment, and the host can
render byte-identical copies locally, so a player choosing a default costs zero
network transfer.

A player can also **record their own** (see below). It stays on their phone —
except that by default a copy is sent to the host once, so the laptop speakers
play *their* sound when they buzz. That toggle is in the player's settings; turn
it off and the clip stays entirely local, playing only through their handset.

Everything is pre-rendered into AudioBuffers when the player taps Join (which
is also the user gesture iOS requires before a page may make noise), so playing
it is a `createBufferSource` + `start()` — microseconds.

### Recording one on the spot

Nobody arrives at a party with a buzzer sound already on their phone, and iOS
offers a web page no way into Voice Memos — a file picker there lists Drive,
Files, video and the photo library, none of which holds a one-second honk. So
the player's settings have a **Record 1s** button: it captures straight from
the microphone, stops itself after a second, and plays the result back. That is
the only way to set a custom sound; there is no file picker.

A recording is **never written to the phone** — no IndexedDB, no file, nothing
to clean up. It lives only in memory and in the one copy sent to the host
screen: close the tab and it is gone.

MediaRecorder ends its stream on a whole frame, so asking for exactly a second
returns about 0.88s. The recorder holds the microphone open ~110 ms past the
cap, which lands the clip on a true second.

The catch is that `getUserMedia` only exists in a secure context, and
`http://192.168.x.x` is not one — `navigator.mediaDevices` is undefined there in
both Safari and Chrome, so there is no permission to grant. The button disables
itself and links to the https address instead. See below.

---

## Identity

Phone number plus name, with **no verification and no SMS**. The number is only
a stable key: it lets someone whose phone locked, backgrounded the tab, or
dropped off Wi-Fi rejoin as themselves with their score intact. Names are
editable at any time from the player's settings, and the host can rename or
remove anyone.

It is stored in memory for the life of the room and nowhere else — no database,
no file, no logging. The host roster only ever displays the last four digits.
Rooms are discarded an hour after the last person leaves. Anyone who knows the
room code can join, which is the right trade for a party in one house; it is
not an access control system.

---

## https, and why you may want it

The server listens on **both** http (`PORT`, default 3000) and https
(`HTTPS_PORT`, default 3443), serving the same rooms from the same process. A
phone on https and a laptop on http sit in the same room with the same clock;
the websocket follows the page, so an https page opens `wss://` and never
trips mixed-content blocking.

You only need https for one thing: **recording a buzzer on a phone**. Everything
else works fine over plain http, which is one less thing to go wrong.

A certificate is found or made at boot, best option first:

| Source | Warning on phones? |
|---|---|
| `TLS_CERT` / `TLS_KEY` env vars | depends on your certificate |
| `mkcert`, if installed | none, once its CA is on the device |
| `openssl` self-signed | yes, once per device |

Certificates land in `.certs/` (gitignored) and are regenerated when they
expire or when the machine's LAN address changes. They carry the LAN IPs as
subject alternative names, are RSA-2048, and are valid 397 days — Safari
rejects server certificates valid much longer than that.

**Self-signed is the awkward path.** Chrome shows an interstitial with
*Advanced → Proceed*. iOS Safari shows *Show Details → visit this website*.
Each guest does this once per device, and on an untrusted certificate iOS gives
no padlock. It works, but it is a poor look when you are handing a phone round.

**mkcert is the one to use if guests will record.** It creates a local CA that
devices can actually trust:

```bash
brew install mkcert && mkcert -install
```

`mkcert -install` needs your password: it writes the CA into the system
keychain, and that is the step that makes the warning go away. Creating the CA
and issuing certificates both work without it, so the server will happily serve
an mkcert certificate that nothing trusts yet — it checks with `security
verify-cert` on boot and says so rather than claiming to be trusted.

Then delete `.certs/` and restart. On each phone, install the CA (AirDrop or
serve `rootCA.pem` from `mkcert -CAROOT`) and enable it under *Settings →
General → About → Certificate Trust Settings*. After that there is no warning
and no exception to tap through.

Set `HTTPS=0` to turn https off altogether.

---

## Hosting it somewhere other than the laptop

It is a plain Node server with no database, so anywhere that runs Node works —
Render, Fly, Railway, a VPS. Set `PORT` if the platform wants a specific one.
Over the public internet, expect round trips of 30–150 ms instead of 5–15 ms;
the clock sync corrects for it, but consider raising the fairness window to
500 ms so slower connections still land inside the collection window.

For a party in one building, **LAN is better**: lower latency, no dependency on
anyone's data signal, and it works if the internet drops.

### If phones can't reach it

- They must be on the **same Wi-Fi**, not cellular, and not a guest network
  that isolates clients from each other.
- Windows Firewall will usually prompt the first time; allow Node on **private**
  networks. To add the rule yourself:

```powershell
New-NetFirewallRule -DisplayName "Buzzer 3000" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow -Profile Private
```

- The host screen lists every address it found; if the first one doesn't work,
  try the others shown underneath.

---

## Layout

```
server.js              rooms, clock sync, buzz ordering, round state machine
tls-cert.js            finds or makes the https certificate at boot
public/
  index.html           landing: join or host
  host.html  js/host.js   host console
  play.html  js/play.js   phone buzzer
  js/net.js            websocket + the clock-sync estimator
  js/sounds.js         synthesised defaults, microphone recording
  app.css
```

Dependencies are `ws` and `qrcode`. No build step, no framework, no bundler —
edit a file and reload.
