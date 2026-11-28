# MMM-Miele

MagicMirror² module that displays Miele device state using the Miele OAuth2 API.

![Miele](miele-logo.png)

## Features

- Shows device name, status, program phase, elapsed / remaining time and temperature
- Animated icon for washing machines
- OAuth2 Authorization Code flow with automatic token refresh
- Reads the first Miele device or a configured `deviceId`
- Multi-language UI labels: EN, DE, IT, FR, ES (`sp` alias included)
- Plays a tone on the mirror when a program finishes, configurable in a web page (see *Finish tone*)

## Requirements

- [MagicMirror²](https://github.com/MagicMirrorOrg/MagicMirror) (Node.js 18 or newer)
- A Miele account with your appliances added in the Miele app
- A Miele developer client (client ID and client secret), see step 1

The module has no npm dependencies, so `npm install` is not needed.

## Installation

### 1. Get a Miele client ID and secret

1. Register at the [Miele Developer portal](https://www.miele.com/developer/) and request access to the third-party API.
2. Note the **client ID** and **client secret** you receive.
3. Register this callback URL (redirect URI) for your client:

   ```
   http://YOUR_MAGICMIRROR_HOST:8080/MMM-Miele/oauth/callback
   ```

   Replace `YOUR_MAGICMIRROR_HOST` with the IP address or host name of your MagicMirror (for example `192.168.1.50`) and `8080` with the port MagicMirror runs on. You will need exactly the same URL in step 4.

### 2. Download the module

```bash
cd ~/MagicMirror/modules
git clone https://github.com/ch1ledbe/MMM-Miele.git
```

### 3. Store the client ID and secret

MagicMirror sends `config.js` to every browser that opens the mirror, so do not put the secret there. Create `.secrets.json` in the module folder instead. Mind the leading dot: MagicMirror's web server hands out every file in the module folder except those whose name starts with a dot.

```bash
nano ~/MagicMirror/modules/MMM-Miele/.secrets.json
```

```json
{
  "clientId": "YOUR_MIELE_CLIENT_ID",
  "clientSecret": "YOUR_MIELE_CLIENT_SECRET"
}
```

Make the file readable only for your user:

```bash
chmod 600 ~/MagicMirror/modules/MMM-Miele/.secrets.json
```

Alternatively, set the environment variables `MIELE_CLIENT_ID` and `MIELE_CLIENT_SECRET` for the MagicMirror process (they take precedence over `.secrets.json`). `clientId` / `clientSecret` in `config.js` still work, but the module logs a warning.

### 4. Add the module to `config.js`

Open `~/MagicMirror/config/config.js` and add this block to the `modules` array:

```javascript
{
  module: "MMM-Miele",
  position: "top_left",
  header: "Miele",
  config: {
    redirectUri: "http://YOUR_MAGICMIRROR_HOST:8080/MMM-Miele/oauth/callback",
    country: "de-CH"
  }
},
```

`redirectUri` must match the URL from step 1 exactly.

`country` is the country your Miele account belongs to, written as language-COUNTRY (for example `de-DE`, `de-CH`, `fr-CH`, `en-GB`). Miele has two login services. The newer one only covers these countries: Germany, Austria, Belgium, Bulgaria, China, Croatia, Cyprus, Czech Republic, Denmark, Estonia, Finland, France, Greece, Hungary, Ireland, Italy, Latvia, Lithuania, Luxembourg, Netherlands, Poland, Portugal, Romania, Slovakia, Slovenia, Spain, Sweden. For any other country (for example Switzerland, the UK, Norway or the US) the module automatically uses Miele's older login service, as Miele recommends. If you leave `country` out, the newer service is used and you pick your country on Miele's sign-in page.

If you want to authorize from another device (phone, laptop), MagicMirror must be reachable in your home network. Set this at the top level of `config.js`:

```javascript
address: "0.0.0.0",
ipWhitelist: ["127.0.0.1", "::ffff:127.0.0.1", "::1", "192.168.1.0/24"],
```

Adjust `192.168.1.0/24` to your home network.

### 5. Start MagicMirror and sign in to Miele

1. Restart MagicMirror (for example `pm2 restart MagicMirror` or `npm run start`).
2. The module shows **Authorization required** and a link. On the Raspberry Pi the link opens automatically in the browser (`autoOpenAuthInBrowser`).
3. Otherwise open the link in a browser on any device in your network.
4. Sign in with your Miele account and allow access.
5. When you see *Miele authorization successful*, close the browser window.

The module stores its tokens in `.tokens.json` (readable only by its owner) and refreshes them automatically. After a few seconds your appliance appears on the mirror.

## Finish tone

When a program ends (the appliance changes from *running* or *paused* to *finished*), the mirror plays a tone. Configure it in the browser at:

```
http://YOUR_MAGICMIRROR_HOST:8080/MMM-Miele/settings
```

The page is protected by an access token. On the first start the module creates a random token, saves it in `.settings-token.json` in the module folder and prints it once in the MagicMirror log (`pm2 logs MagicMirror`). Show it any time with:

```bash
cat ~/MagicMirror/modules/MMM-Miele/.settings-token.json
```

Enter the token on the page, or open `http://YOUR_MAGICMIRROR_HOST:8080/MMM-Miele/settings?token=YOUR_TOKEN` once (handy as a bookmark or QR code). The browser then stays logged in for a year; *Log out* on the page ends that. To use your own token instead, set the environment variable `MIELE_SETTINGS_TOKEN` for the MagicMirror process (at least 12 characters). To create a new token, delete `.settings-token.json` and restart MagicMirror; this logs out every browser.

Scripts can use the API with the header `Authorization: Bearer YOUR_TOKEN`.

On the page you can:

- turn the tone on or off
- choose a built-in tone (Chime, Ding-Dong, Beep, Melody, Bell, Alarm) or one of your own sound files
- set the volume and how often the tone repeats (1–10)
- set quiet hours (for example 22:00–07:00) during which no tone is played
- preview the tone in your own browser, or play it on the mirror

Settings are saved in `sound-settings.json` in the module folder and take effect immediately, no restart needed. The page is shown in German if your browser is set to German, otherwise in English.

**Own sounds:** copy `.mp3`, `.wav`, `.ogg` or `.m4a` files into the module's `sounds` folder and reload the settings page. File names may contain letters, digits, spaces, `.`, `_`, `-` and parentheses.

**Starting values in `config.js` (optional):** until the settings page has saved once, these are used:

```javascript
config: {
  finishSound: { enabled: true, tone: "chime", volume: 70, repeat: 2 }
}
```

**No sound?**

- The mirror needs working audio output (on a Raspberry Pi check `raspi-config` → *System Options* → *Audio* and the volume with `alsamixer`).
- The MagicMirror Electron window plays sound without interaction. If you show the mirror in Chromium/Chrome instead, start it with `--autoplay-policy=no-user-gesture-required`.
- The tone rings only after the module has seen the program running. If MagicMirror is restarted while a program is already finished, no tone is played.
- Each finished program also sends the MagicMirror notification `MIELE_PROGRAM_FINISHED`, so other modules can react too.

## Updating

```bash
cd ~/MagicMirror/modules/MMM-Miele
git pull
```

Then restart MagicMirror. Your `.secrets.json`, `.tokens.json` and the finish tone settings are not touched by updates.

**Updating from an older version:** older versions used `secrets.json` and `tokens.json` without the dot, which MagicMirror's web server could hand out to anyone who can reach the mirror. On the first start after the update the module renames them automatically; you stay logged in. If the log says it could not rename them, rename them by hand. As a precaution, consider creating a new client secret in the Miele Developer portal if your mirror was reachable from outside your home network.

## Configuration options

| Option | Default | Description |
|---|---|---|
| `redirectUri` | `http://localhost:8090/MMM-Miele/oauth/callback` | Callback URL, must match the one registered at Miele |
| `country` | `""` | Country of your Miele account, e.g. `"de-CH"`; picks the login service and preselects the country (see step 4) |
| `authProvider` | `"auto"` | Miele login service: `"auto"` (by `country`), `"new"` or `"legacy"` |
| `deviceId` | `null` | Miele device ID (fabrication number) to show; `null` uses the first device |
| `updateInterval` | `60000` | Update interval in milliseconds (minimum 15000) |
| `showDeviceName` | `true` | Show the device name |
| `showProgramPhase` | `true` | Show the current program phase |
| `showElapsedRemaining` | `true` | Show elapsed and remaining time while a program runs |
| `fallbackLabel` | `"Miele"` | Title used when no device name is available |
| `animationSpeed` | `0` | Fade time for display updates in milliseconds |
| `autoOpenAuthInBrowser` | `true` | Open the authorization link on the MagicMirror device (uses `xdg-open`) |
| `autoOpenOnlyOnce` | `true` | Open the link only once per start |
| `authEndpoint` | Miele default | OAuth authorization URL |
| `tokenEndpoint` | Miele default | OAuth token URL |
| `apiBase` | `https://api.mcs3.miele.com/v1` | Miele API base URL |
| `scope` | `"openid mcs_thirdparty_read"` | Requested OAuth scope |
| `tokenFile` | `"tokens.json"` | File name for stored tokens (in the module folder; saved with a leading dot, e.g. `.tokens.json`) |
| `finishSound` | see *Finish tone* | Starting values for the finish tone; the settings page overrides them |

You normally only need `redirectUri`, and `deviceId` if you have more than one appliance.

## Troubleshooting

- **Invalid configuration** on the mirror: check `redirectUri` and any endpoint you changed (see *Security*). The MagicMirror log shows details.
- **"Client not found" on Miele's sign-in page**: the `clientId` is wrong, for example your Miele account email instead of the client ID from the Developer portal (check `.secrets.json`, `MIELE_CLIENT_ID` and `config.js`). If the ID is right, check that your client is approved in the portal and that `country` is set; to try the other login service, set `authProvider` to `"legacy"` or `"new"`. Restart MagicMirror after each change.
- **Login works but stops after switching `country` or `authProvider`**: tokens from one login service are not valid on the other. Delete `.tokens.json`, restart and sign in again.
- **Missing OAuth2 configuration**: `.secrets.json` is missing, has a typo, or is not in the module folder.
- **Miele authorization failed**: the redirect URI does not match the one registered at Miele, or the link is older than 10 minutes. Restart MagicMirror for a new link.
- **Configured deviceId not found**: check the ID in the Miele app or remove `deviceId`.
- **Link another Miele account**: delete `.tokens.json` in the module folder and restart MagicMirror.

## Files

- `MMM-Miele.js` – front-end module
- `node_helper.js` – OAuth2 and API calls
- `miele.css` – styling
- `tones.js` – tone player (used by the mirror and the settings page)
- `public/settings.html` – settings page for the finish tone
- `sounds/` – your own sound files
- `sound-settings.json` – created when you save the finish tone settings (not in Git)
- `.settings-token.json` – access token for the settings page, created on the first start (not in Git)
- `miele-logo.png` – logo
- `translations/*.json` – translations
- `.secrets.json` – your client ID and secret (you create it, not in Git)
- `.tokens.json` – created automatically after the first successful login (not in Git)

## Security

- `authEndpoint`, `tokenEndpoint` and `apiBase` must be `https` URLs on `miele.com` or `miele-iot.com`; other values are rejected.
- `tokenFile` must be a plain file name (e.g. `tokens.json`); it is always stored in the module folder, with a leading dot.
- The configuration is accepted once per MagicMirror start. After changing `config.js`, restart MagicMirror.
- `/MMM-Miele/oauth/start` is refused while the module is authorized. To link another account, delete `.tokens.json` and restart.
- An authorization link is valid for 10 minutes and can be used once.
- The settings page `/MMM-Miele/settings` and its API need the access token. The browser keeps only a value derived from the token, in an `HttpOnly`, `SameSite=Strict` cookie. After 10 wrong tokens within 15 minutes, all logins are refused for the rest of that time, which also locks you out briefly. Changes are accepted only as JSON from the same host, so other websites cannot change them through your browser. All values are checked; only built-in tones or files in `sounds/` can be selected.
- MagicMirror serves the whole `modules` folder as plain files; only names starting with a dot are skipped. That is why `.secrets.json`, `.tokens.json` and `.settings-token.json` start with a dot; the module renames older files without the dot on start. Keep `ipWhitelist` limited to your home network, and use `https` if the token should not travel unencrypted.
- With an `http://` `redirectUri` the authorization code travels unencrypted through your local network. Keep MagicMirror reachable only from your home network (`address` / `ipWhitelist` in `config.js`), or use `https`.

## License

[MIT](LICENSE)
