/**
 * node_helper.js
 * 
 * High-performance Node helper for the MMM-NexusDashboard module.
 * Securely handles configuration reading, environment secrets, NWS API calls,
 * and the Immich private asset streaming proxy.
 */
// Load environment variables from the MagicMirror root directory
const path = require("path");

const NodeHelper = require("node_helper");
const fs = require("fs");
const { exec, execFile } = require("child_process");
const formatter = require("./lib/formatter.js");
const TuyaWeatherClient = require("./lib/TuyaWeatherClient.js");
const RtlWeatherClient = require("./lib/RtlWeatherClient.js");
const ConsoleMqttClient = require("./lib/ConsoleMqttClient.js");
const CwopClient = require("./lib/CwopClient.js");
const PwsWeatherClient = require("./lib/PwsWeatherClient.js");
const XweatherClient = require("./lib/XweatherClient.js");
const LightningMqttClient = require("./lib/LightningMqttClient.js");

// Immich now sits behind a Cloudflare-fronted reverse proxy (photos.erinandken.net)
// instead of a bare LAN URL. Cloudflare's bot filtering blocks Node's default
// fetch User-Agent outright (403 "Just a moment..." challenge page) before the
// request ever reaches Immich - this UA is just enough to look like a real
// browser and get through.
const IMMICH_FETCH_USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

// Maps an NWS event name to one of the hazard icons in assets/icons/.
// Falls back to the generic "ebs" icon for anything unmapped rather than
// silently showing nothing.
function resolveWatchIcon(eventName) {
    const name = (eventName || "").toLowerCase();
    const iconMap = [
        { match: "tornado", icon: "tornado" },
        { match: "hurricane", icon: "hurricane" },
        { match: "tropical storm", icon: "hurricane" },
        { match: "blizzard", icon: "blizzard" },
        { match: "ice storm", icon: "icestorm" },
        { match: "flood", icon: "flood" },
        { match: "thunderstorm", icon: "thunderstorm" },
        { match: "severe", icon: "thunderstorm" },
        { match: "gale", icon: "gale" },
        { match: "heat", icon: "heat" },
        { match: "fog", icon: "fog" }
    ];
    const found = iconMap.find(m => name.includes(m.match));
    return found ? found.icon : "ebs";
}

// Groups NWS's per-hour forecast periods into wider buckets for a compact
// strip - default 8 buckets of 3 hours each covers a rolling 24h window
// starting from the current hour (NWS's hourly endpoint already returns
// periods starting at "now", so no date math needed to find the start).
// Reuses the exact same nexus-forecast-strip/day-col markup and CSS the
// old 5-day strip used - just more (narrower) columns and hour labels
// instead of day names, so this doesn't add any new vertical footprint
// versus what was already budgeted for that row.
function formatHourlyBuckets(periods, bucketSizeHours = 3, bucketCount = 8) {
    if (!periods || periods.length === 0) return [];
    const buckets = [];
    for (let i = 0; i < bucketCount; i++) {
        const period = periods[i * bucketSizeHours];
        if (!period) break;
        const label = i === 0
            ? "Now"
            : new Date(period.startTime)
                .toLocaleTimeString("en-US", { hour: "numeric" })
                .replace(" ", "")
                .toUpperCase();
        buckets.push({
            label: label,
            icon: period.icon,
            shortForecast: period.shortForecast,
            temperature: period.temperature,
            probabilityOfPrecipitation: period.probabilityOfPrecipitation?.value ?? null
        });
    }
    return buckets;
}

// Ecowitt WH31 fridge/freezer sensors, distinguished by their physical
// dip-switch channel (see RtlWeatherClient's onFridgeSensorUpdate). Channel
// 5 (Deep Freezer) is deliberately left out of this map rather than hard-
// coded as absent - it's not currently reporting, but the moment it does,
// it'll need its own entry here to start alerting on it. Until then, a
// reading on channel 5 simply matches nothing below and is ignored.
// WH31 sensors report roughly once a minute - 10 minutes of silence means
// the channel actually went quiet (dead battery, out of RF range), not
// just normal poll jitter. Same threshold FridgeTempsCard.js's
// isChannelStale uses for the deep-dive graph view.
const FRIDGE_STALE_MS = 10 * 60 * 1000;

const FRIDGE_FREEZER_CHANNELS = {
    1: { location: "Kitchen Fridge", thresholdF: 40, debounceMs: 30 * 60 * 1000 },
    2: { location: "Kitchen Freezer", thresholdF: 15, debounceMs: 45 * 60 * 1000 },
    3: { location: "Garage Fridge", thresholdF: 40, debounceMs: 30 * 60 * 1000 },
    4: { location: "Garage Freezer", thresholdF: 15, debounceMs: 45 * 60 * 1000 }
};

// How long rtl_433 can go without a reading before we fail over back to
// Tuya cloud polling - deliberately much more forgiving than
// RtlWeatherClient's own staleTimeoutMs (see lib/RtlWeatherClient.js),
// which only governs the "sensorOnline" UI badge and fires in ~90s. That
// timeout is right for a badge but far too twitchy for deciding whether to
// start hitting a rate-limited paid API, so this is a separate threshold.
const TUYA_WATCHDOG_STALE_MS = 37 * 60 * 1000; // 37 min = ~2x rtl_433's ~19min cadence, minus a minute of margin
const TUYA_WATCHDOG_CHECK_INTERVAL_MS = 60 * 1000; // check every minute - in-process only, costs no API calls

// How often to actually hit the Tuya cloud API while it's standing in for
// a silent rtl_433. Tuya is a rate-limited paid API and this is a failover
// path, not the primary source, so it polls once an hour rather than once
// a minute. start() always fetches immediately, so a failover still shows
// a reading right away - the interval only governs the refreshes after it.
const TUYA_FAILOVER_POLL_MS = 60 * 60 * 1000; // 1 hour

// Floor on how often the boot-time Tuya fetch may actually fire, persisted
// to disk so it survives a process restart. Backstop for the kind of
// crash-restart loop the Sept 30 Wayland-socket boot race caused: pm2 was
// relaunching the whole process every few seconds, and since
// startTuyaWeatherClient() fires an immediate fetch on every single start,
// each restart was its own fresh Tuya API call - the systemd fix (waiting
// for the Wayland socket before `pm2 resurrect`) addresses that race
// directly, but this stops the next unrelated crash loop from doing the
// same thing again before anyone notices.
const TUYA_BOOT_FETCH_MIN_SPACING_MS = 5 * 60 * 1000; // 5 min

// YYYY-MM-DD in local time - used to detect a day rollover for the
// station's daily high/low and rain-since-midnight baseline.
function localDateString(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
}

module.exports = NodeHelper.create({

    start: function() {
        console.log("[Nexus OS] Backend service helper started.");
        this.configPath = path.join(__dirname, "config");

        // Calendar locations/times, kept in sync by MMM-NexusDashboard.js's
        // SYNC_CALENDAR_LOCATIONS notification every time the core calendar
        // module broadcasts. This is separate from the on-demand
        // GET_TRAVEL_TIMES payload because the prediction scheduler below
        // has to run independent of whether anyone's looking at the Travel
        // workspace - it can't wait for TravelCard to hand it agenda data.
        this.calendarLocations = [];

        // { "<location>|<startDate>": { eventTitle, location, appointmentTime,
        //   baselineDurationSec, baselineCapturedAt, refinedDurationSec,
        //   refinedCapturedAt, suggestedLeaveTime } }
        this.travelPredictions = this.loadPredictions();

        // Runs regardless of workspace/card visibility - checks every 15
        // minutes whether any upcoming appointment needs its ~24h-ahead
        // baseline reading captured, or its day-of refined reading taken.
        // Also runs once immediately at startup in case the Pi rebooted
        // mid-cycle and a check window was missed while it was down.
        this.runPredictionScheduler();
        setInterval(() => this.runPredictionScheduler(), 15 * 60 * 1000);


        // Aurora badge state, refreshed independently of screen/workspace -
        // cheap Kp poll always runs; the heavier OVATION lookup only fires
        // when Kp actually crosses the threshold worth telling anyone about.
        this.auroraCache = { badgeVisible: false, kpValue: null, probability: null, updatedAt: null };
        this.runAuroraCheck();
        setInterval(() => this.runAuroraCheck(), 15 * 60 * 1000);

        // Lightning threat badge state, refreshed independently of screen/
        // workspace by XweatherClient's own poll timer - see
        // startXweatherClient() below. Defaulted here (not just inside
        // startXweatherClient) so NEXUS_INIT always has something sane to
        // replay even when XWEATHER_CLIENT_ID/SECRET are missing and that
        // client never actually starts.
        this.lightningCache = { hasThreat: false, severe: false, threatCount: 0, nearestThreat: null, updatedAt: null };

        // Local AS3935 hardware sensor state - deliberately separate cache/
        // notification name (lightningStrikeCache / NEXUS_LIGHTNING_STRIKE)
        // from the Xweather cloud threat badge above (lightningCache /
        // NEXUS_LIGHTNING_UPDATE). Same underlying phenomenon, two
        // unrelated data sources with different latency/reliability
        // characteristics - keeping them as separate caches avoids one
        // silently overwriting or racing the other. sensorConfirmed
        // mirrors rtlConfirmed's role: lets LightningStrikeCard tell "no
        // strikes yet" apart from "no sensor hooked up at all" (School-
        // workspace-only, LIGHTNING_SENSOR_ENABLED gated - see
        // startLightningSensor() below). Fed over MQTT from one or more
        // remote ESP32 nodes now, not a locally-spawned daemon - see
        // lib/LightningMqttClient.js.
        this.lightningStrikeCache = { sensorConfirmed: false, lastStrike: null, updatedAt: null };
        this.startLightningSensor();

        // Persisted rolling history (temp/pressure snapshots, ~5min
        // sampling) plus the daily high/low and rain-since-midnight
        // baseline, so a pm2 restart mid-day doesn't lose either - see
        // loadStationHistory()/recordStationSnapshot() below. rain_mm from
        // the sensor is a raw cumulative tipping-bucket counter (0.4mm/tip)
        // that counts up forever rather than resetting daily, so "rain
        // today" has to be computed here as a delta against a baseline
        // captured at local midnight - the station itself doesn't expose a
        // daily total.
        this.stationHistoryData = this.loadStationHistory();

        // Live outdoor/indoor readings from the VEVOR weather station.
        // Two possible sources feed this cache - see
        // startWeatherStationClients() below for how they're arbitrated.
        // windDirDeg and rainMm are rtl_433-only (Tuya cloud never
        // reported a trustworthy rainfall figure, and didn't expose wind
        // direction at all) - they simply stay null when Tuya is the
        // active source.
        this.stationCache = {
            outdoorTempF: null,
            indoorTempF: null,
            outdoorHumidity: null,
            indoorHumidity: null,
            pressureInHg: null,
            windSpeedKnots: null,
            windGustKnots: null,
            windDirDeg: null,
            rainMm: null,
            lightIntensityKlux: null,
            uvIndex: null,
            batteryStatus: null,
            sensorOnline: false,
            lastUpdated: null
        };
        this.startWeatherStationClients();

        // Latch state for the fridge/freezer alerting, keyed by channel
        // (1-4, see FRIDGE_FREEZER_CHANNELS above). Kept in-memory only,
        // not persisted like stationHistory/travel.json - a helper restart
        // mid-debounce just re-starts that channel's over-threshold timer
        // from zero, delaying a first-time alert by up to its debounce
        // window. Acceptable for a badge-tier, develops-over-hours alert
        // (per the build brief) versus the added complexity of persisting
        // and rehydrating timer state across restarts.
        this.fridgeAlertState = {};

        // 24h temp history per channel, persisted to fridgeHistory.json -
        // unlike fridgeAlertState above, this one IS persisted (mirrors
        // stationHistory.json) since a graph losing its trailing hours on
        // every helper restart would be far more noticeable than the
        // alert debounce restarting from zero.
        this.fridgeHistoryData = this.loadFridgeHistory();

        // Setup secure proxy route for private Immich assets
        this.expressApp.get("/nexus-immich-proxy/:assetId", async (req, res) => {
            const env = this.parseEnvFile();
            const url = env.IMMICH_URL;
            const apiKey = env.IMMICH_API_KEY;
            
            if (!url || !apiKey) {
                return res.status(500).send("Immich credentials missing.");
            }

            try {
                // Immich's size param takes named values ("preview", "thumbnail",
                // "fullsize") — the old single-letter values like "L" are not a
                // real option and were silently being ignored/rejected.
                const response = await fetch(`${url}/api/assets/${req.params.assetId}/thumbnail?size=preview`, {
                    // Cloudflare in front of the reverse-proxied Immich instance
                    // blocks Node's default fetch User-Agent as a bot - a real
                    // browser UA gets through without touching the CF config.
                    headers: { "x-api-key": apiKey, "User-Agent": IMMICH_FETCH_USER_AGENT }
                });

                if (!response.ok) throw new Error("Failed to fetch image from Immich API.");
                
                res.setHeader("Content-Type", response.headers.get("content-type") || "image/jpeg");
                // node-fetch's response.body was a Node.js Readable stream,
                // so .pipe(res) worked directly. Native fetch's response.body
                // is a Web ReadableStream (per the Fetch spec) - no .pipe()
                // method exists on it. Buffering the whole image and sending
                // it in one shot is simplest and plenty fast for
                // thumbnail-sized images; Node.js's Readable.fromWeb() is the
                // streaming alternative if these images were ever large
                // enough that buffering became a concern.
                const imageBuffer = Buffer.from(await response.arrayBuffer());
                res.send(imageBuffer);
            } catch (error) {
                res.status(500).send(error.message);
            }
        });
    },

    /**
     * Parses the private .env file located inside config/
     * Sanitizes trailing commas, single quotes, and double quotes.
     */
    parseEnvFile: function() {
        const envPath = path.join(this.configPath, ".env");
        const config = {};
        
        if (!fs.existsSync(envPath)) {
            console.error("[Nexus Helper] Error: .env file is missing from config directory.");
            return config;
        }

        const lines = fs.readFileSync(envPath, "utf-8").split("\n");
        lines.forEach(line => {
            const trimmed = line.trim();
            if (trimmed && !trimmed.startsWith("#")) {
                const parts = trimmed.split("=");
                if (parts.length >= 2) {
                    const key = parts[0].trim();
                    let value = parts.slice(1).join("=").trim();

                    // Strip a trailing " # comment" (unquoted values only - a
                    // quoted value like CALENDAR_URL could legitimately
                    // contain '#', so leave quoted values alone here).
                    const isQuoted = (value.startsWith('"') && value.endsWith('"')) ||
                        (value.startsWith("'") && value.endsWith("'"));
                    if (!isQuoted) {
                        const commentIndex = value.indexOf("#");
                        if (commentIndex !== -1) {
                            value = value.slice(0, commentIndex).trim();
                        }
                    }

                    // Sanitize trailing commas and quotation marks from manual configuration entry
                    if (value.endsWith(",")) {
                        value = value.slice(0, -1).trim();
                    }
                    if ((value.startsWith('"') && value.endsWith('"')) ||
                        (value.startsWith("'") && value.endsWith("'"))) {
                        value = value.slice(1, -1).trim();
                    }
                    
                    config[key] = value;
                }
            }
        });

        return config;
    },

    /**
     * Starts both weather-station data sources and arbitrates between
     * them. rtl_433 is the preferred source once it proves itself - ~20s
     * cadence versus Tuya cloud's ~20min lag is a real difference for a
     * "Right Now" panel. But rtl_433 depends on a USB SDR dongle actually
     * being plugged in and rtl_433 being installed/on PATH, either of
     * which could be true in dev and not (yet) on a freshly cloned Pi -
     * e.g. the school deployment. So: start both, let whichever reports
     * first win, and once rtl_433 has proven itself within the grace
     * window, stop Tuya polling so the two sources don't keep overwriting
     * stationCache with different lag/precision. If rtl_433 never reports
     * within the grace window, Tuya just keeps running indefinitely -
     * degraded (slower) station data beats no station data.
     *
     * 2026-12-07: there are now two LOCAL sources, rtl_433 and the console
     * over the LAN (lib/ConsoleMqttClient.js). Both hear the same outdoor
     * unit, so they are merged by recency in applyLocalStationReading():
     * whichever reported last wins. rtlConfirmed now means "a local source
     * has confirmed", and Tuya cloud is only the fallback when BOTH local
     * sources have been silent for TUYA_WATCHDOG_STALE_MS.
     */
    startWeatherStationClients: function() {
        const RTL_GRACE_MS = 2 * 60 * 1000;
        this.rtlConfirmed = false;
        this.tuyaRunning = false;
        this.lastRtlReadingAt = null;
        // Last outdoor reading time per local source, and who sent the latest.
        this.lastLocalReadingAt = { rtl_433: null, console: null };
        this.lastLocalSource = null;

        this.startTuyaWeatherClient();
        this.startRtlWeatherClient();
        this.startConsoleWeatherClient();
        this.startCwopClient();
        this.startPwsWeatherClient();
        this.startXweatherClient();

        setTimeout(() => {
            if (!this.rtlConfirmed) {
                console.warn("[Nexus Station] No rtl_433 reading within the grace window - staying on Tuya cloud polling.");
            }
        }, RTL_GRACE_MS);

        // Watchdog: if rtl_433 has already proven itself once but then goes
        // quiet for a long while (crash loop, dead battery, SDR unplugged),
        // fail back over to Tuya cloud polling until rtl_433 recovers. Stays
        // out of the way entirely on deployments where rtl_433 never gets
        // confirmed in the first place (e.g. no SDR dongle) - Tuya just
        // keeps running indefinitely there, same as before this watchdog
        // existed.
        this.tuyaWatchdogTimer = setInterval(() => {
            if (!this.rtlConfirmed) return; // no local source ever confirmed (e.g. no SDR dongle, no console bridge) - Tuya just stays on
            if (this.lastRtlReadingAt === null) return;
            const silentForMs = Date.now() - this.lastRtlReadingAt; // newest reading from EITHER local source
            if (silentForMs > TUYA_WATCHDOG_STALE_MS && !this.tuyaRunning) {
                console.warn(`[Nexus Station] rtl_433 and console both silent for ${Math.round(silentForMs / 60000)} min - failing over to Tuya cloud.`);
                this.startTuyaPolling();
            }
        }, TUYA_WATCHDOG_CHECK_INTERVAL_MS);
    },

    /**
     * Idempotent start/stop wrappers around tuyaClient.start()/stop(),
     * tracked via this.tuyaRunning so both the initial boot-time start and
     * the watchdog's failover start go through the same logged path.
     */
    startTuyaPolling: function() {
        if (!this.tuyaClient || this.tuyaRunning) return;
        console.log(`[Nexus Station][Tuya] Starting Tuya cloud polling (every ${Math.round(this.tuyaClient.pollIntervalMs / 60000)} min).`);
        this.tuyaClient.start();
        this.tuyaRunning = true;
    },

    stopTuyaPolling: function() {
        if (!this.tuyaClient || !this.tuyaRunning) return;
        console.log("[Nexus Station][Tuya] Stopping Tuya cloud polling.");
        this.tuyaClient.stop();
        this.tuyaRunning = false;
    },

    /**
     * Reads CWOP credentials from .env and starts the outbound push to
     * NOAA's Citizen Weather Observer Program. Missing credentials disable
     * this quietly, same pattern as the inbound station clients - CWOP is
     * a nice-to-have contribution, not something the rest of the dashboard
     * depends on.
     */
    startCwopClient: function() {
        const env = this.parseEnvFile();
        if (String(env.CWOP_ENABLED).toLowerCase() === "false") return;
        if (!env.CWOP_STATION_ID || !env.CWOP_LATITUDE || !env.CWOP_LONGITUDE) {
            console.warn("[Nexus CWOP] Station ID or lat/lon missing from .env - CWOP posting disabled.");
            return;
        }

        this.cwopClient = new CwopClient({
            stationId: env.CWOP_STATION_ID,
            latitude: parseFloat(env.CWOP_LATITUDE),
            longitude: parseFloat(env.CWOP_LONGITUDE),
            host: env.CWOP_HOST || "cwop.aprs.net",
            port: env.CWOP_PORT ? parseInt(env.CWOP_PORT, 10) : 14580,
            pushIntervalMs: env.CWOP_PUSH_INTERVAL_MS ? parseInt(env.CWOP_PUSH_INTERVAL_MS, 10) : undefined
        });
        this.cwopClient.getReading = () => ({ ...this.stationCache, ...this.computeStationExtras() });
        this.cwopClient.start();
    },

    /**
     * Reads PWSWeather credentials from .env and starts the outbound push
     * to PWSWeather (Vaisala Xweather / AerisWeather Contributor Plan).
     */
    startPwsWeatherClient: function() {
        const env = this.parseEnvFile();
        if (String(env.PWSWEATHER_ENABLED).toLowerCase() === "false") return;
        if (!env.PWSWEATHER_STATION_ID || !env.PWSWEATHER_STATION_KEY) {
            console.warn("[Nexus PWSWeather] Station ID or station key missing from .env - PWSWeather posting disabled.");
            return;
        }

        this.pwsWeatherClient = new PwsWeatherClient({
            stationId: env.PWSWEATHER_STATION_ID,
            stationKey: env.PWSWEATHER_STATION_KEY,
            baseUrl: env.PWSWEATHER_BASE_URL,
            pushIntervalMs: env.PWSWEATHER_PUSH_INTERVAL_MS ? parseInt(env.PWSWEATHER_PUSH_INTERVAL_MS, 10) : undefined
        });
        this.pwsWeatherClient.getReading = () => ({ ...this.stationCache, ...this.computeStationExtras() });
        this.pwsWeatherClient.start();
    },

    /**
     * Reads Xweather (AerisWeather Contributor Plan) credentials from .env
     * and starts the inbound poll of the Lightning Threats endpoint - the
     * one read-side use of the free API access granted for sharing data
     * with PWSWeather (see startPwsWeatherClient above). Reuses the
     * dashboard's own LATITUDE/LONGITUDE rather than requiring separate
     * coordinates. Missing credentials/coordinates disable this quietly,
     * same pattern as CWOP/PWSWeather - the lightning badge is a nice-to-
     * have, not something the rest of the dashboard depends on.
     */
    startXweatherClient: function() {
        const env = this.parseEnvFile();
        if (String(env.XWEATHER_ENABLED).toLowerCase() === "false") return;
        if (!env.XWEATHER_CLIENT_ID || !env.XWEATHER_CLIENT_SECRET) {
            console.warn("[Nexus Xweather] Client ID or secret missing from .env - lightning threat badge disabled.");
            return;
        }
        if (!env.LATITUDE || !env.LONGITUDE) {
            console.warn("[Nexus Xweather] LATITUDE/LONGITUDE missing from .env - lightning threat badge disabled.");
            return;
        }

        this.xweatherClient = new XweatherClient({
            clientId: env.XWEATHER_CLIENT_ID,
            clientSecret: env.XWEATHER_CLIENT_SECRET,
            latitude: parseFloat(env.LATITUDE),
            longitude: parseFloat(env.LONGITUDE),
            pollIntervalMs: env.XWEATHER_POLL_INTERVAL_MS ? parseInt(env.XWEATHER_POLL_INTERVAL_MS, 10) : undefined
        });
        this.xweatherClient.onUpdate = (reading) => {
            this.lightningCache = reading;
            this.sendSocketNotification("NEXUS_LIGHTNING_UPDATE", this.lightningCache);
        };
        this.xweatherClient.start();
    },

    /**
     * Subscribes to MQTT lightning events published by one or more ESP32
     * "LightningNode" units (see arduino/LightningNode/, once it's checked
     * in) - each carries its own AS3935 wired over SPI, decoupled from the
     * Pi's own RF noise entirely (the whole reason this moved off the Pi -
     * see git history for the earlier local-SPI-daemon version this
     * replaced, lib/LightningSensorClient.js and scripts/lightning/).
     * School-workspace-only feature (see LightningStrikeCard.js) - off by
     * default so any deployment without a broker configured (e.g. this
     * repo's Home Pi) sees zero behavior change.
     *
     * Multiple nodes can publish under the same topic prefix (e.g. "attic"
     * at home, "school-office" at school) - sensorConfirmed just means "at
     * least one node has been heard from," and lastStrike is the most
     * recent real strike across all of them. Good enough for a single-card,
     * go/no-go UI; revisit if a future card needs per-node status.
     */
    startLightningSensor: function() {
        const env = this.parseEnvFile();
        if (env.LIGHTNING_SENSOR_ENABLED !== "true") return;
        if (!env.LIGHTNING_MQTT_URL) {
            console.warn("[Nexus Lightning] LIGHTNING_SENSOR_ENABLED is true but LIGHTNING_MQTT_URL is missing - sensor disabled.");
            return;
        }

        this.lightningMqttClient = new LightningMqttClient({
            url: env.LIGHTNING_MQTT_URL,
            topicPrefix: env.LIGHTNING_MQTT_TOPIC_PREFIX || "nexus/lightning",
            username: env.LIGHTNING_MQTT_USERNAME,
            password: env.LIGHTNING_MQTT_PASSWORD,
            staleMs: env.LIGHTNING_MQTT_STALE_MS ? parseInt(env.LIGHTNING_MQTT_STALE_MS, 10) : undefined
        });

        this._lastNoiseLogAt = {};
        this._lastLightningPushAt = 0;

        this.lightningMqttClient.onReady = () => {
            console.log("[Nexus Lightning] First MQTT lightning node online - sensor confirmed live.");
            this.lightningStrikeCache = { ...this.lightningStrikeCache, sensorConfirmed: true, updatedAt: Date.now() };
            this.sendSocketNotification("NEXUS_LIGHTNING_STRIKE", this.lightningStrikeCache);
        };

        this.lightningMqttClient.onStrike = (event) => {
            console.log(`[Nexus Lightning] Strike detected from "${event.node}": ~${event.distance_km}km, energy ${event.energy}`);
            this.lightningStrikeCache = {
                ...this.lightningStrikeCache,
                sensorConfirmed: true,
                lastStrike: { distanceKm: event.distance_km, energy: event.energy, ts: event.ts, node: event.node },
                updatedAt: Date.now()
            };
            this.sendSocketNotification("NEXUS_LIGHTNING_STRIKE", this.lightningStrikeCache);

            // One push per storm, not one per strike - a single storm can
            // throw off many strikes in quick succession, so only push on
            // the first one seen in 30 min of quiet.
            const now = Date.now();
            if (now - this._lastLightningPushAt >= 30 * 60 * 1000) {
                this._lastLightningPushAt = now;
                this.sendLightningAlertPush(event);
            }
        };

        // Disturber/noise events are intentionally not broadcast to the
        // frontend - expected background chatter, not something a badge
        // should surface (see LightningStrikeCard.js). Logged here at a
        // throttled rate per node just so a noisy node stays visible in the
        // console without drowning it - bench testing saw 10+/sec.
        this.lightningMqttClient.onNoise = (event) => {
            const lastLog = this._lastNoiseLogAt[event.node] || 0;
            if (Date.now() - lastLog > 10000) {
                this._lastNoiseLogAt[event.node] = Date.now();
                console.log(`[Nexus Lightning] "${event.node}" reporting ${event.type} (further ${event.type} logs from this node throttled to 1/10s)`);
            }
        };

        // No message from any node = no way to know a strike happened, so
        // once the last node drops offline this reverts to the same "sensor
        // offline" state the card shows before anything's ever connected.
        this.lightningMqttClient.onNodeStatus = (nodeName, online) => {
            console.log(`[Nexus Lightning] Node "${nodeName}" is now ${online ? "online" : "offline"}`);
            if (!online) {
                const anyOnline = Object.values(this.lightningMqttClient.nodes).some((n) => n.online);
                if (!anyOnline) {
                    this.lightningStrikeCache = { ...this.lightningStrikeCache, sensorConfirmed: false, updatedAt: Date.now() };
                    this.sendSocketNotification("NEXUS_LIGHTNING_STRIKE", this.lightningStrikeCache);
                }
            }
        };

        this.lightningMqttClient.start();
    },

    /**
     * Reads Tuya credentials from .env and starts the always-on station
     * poller. Missing credentials disable station polling with a warning
     * rather than crashing the whole helper - the rest of the dashboard
     * (weather, calendar, travel, etc.) should keep working fine without it.
     */
    startTuyaWeatherClient: function() {
        const env = this.parseEnvFile();
        if (String(env.TUYA_ENABLED).toLowerCase() === "false") return;
        if (!env.TUYA_CLIENT_ID || !env.TUYA_CLIENT_SECRET || !env.TUYA_DEVICE_ID) {
            console.warn("[Nexus Station Helper] Tuya credentials missing from .env - weather station polling disabled.");
            return;
        }

        this.tuyaClient = new TuyaWeatherClient({
            clientId: env.TUYA_CLIENT_ID,
            clientSecret: env.TUYA_CLIENT_SECRET,
            deviceId: env.TUYA_DEVICE_ID,
            baseUrl: (env.TUYA_BASE_URL || "https://openapi.tuyaus.com").trim(),
            // Defaults to the hourly failover rate; TUYA_POLL_INTERVAL_MS in
            // .env still overrides it (e.g. to poll faster on a box with no
            // SDR dongle, where Tuya is the only station source there is).
            pollIntervalMs: parseInt(env.TUYA_POLL_INTERVAL_MS || String(TUYA_FAILOVER_POLL_MS), 10)
        });

        this.tuyaClient.onUpdate = (reading) => {
            // Gate on "is Tuya currently the active source", NOT on
            // rtlConfirmed. rtlConfirmed latches true on the first rtl_433
            // reading and is never reset, so gating on it meant that once
            // rtl_433 had worked even once, every later watchdog failover
            // fetched from Tuya and then threw the result away - burning
            // API calls while the dashboard kept showing stale rtl_433
            // data for the whole outage. tuyaRunning tracks the actual
            // failover state, and stopTuyaPolling() clears it the moment
            // rtl_433 recovers, so this still ignores any in-flight poll
            // that lands after the handover.
            if (!this.tuyaRunning) return;
            this.stationCache = { ...this.stationCache, ...reading };
            console.log(`[Nexus Station][Tuya] Poll OK: ${reading.outdoorTempF?.toFixed(1)}\u00b0F outdoor, ${reading.indoorTempF?.toFixed(1)}\u00b0F indoor (sensorOnline=${reading.sensorOnline})`);
            this.recordStationSnapshot(this.stationCache);
            this.broadcastStationData();
        };

        // Gate the boot-time fetch itself (not just the hourly interval
        // after it) against the persisted floor - see
        // TUYA_BOOT_FETCH_MIN_SPACING_MS above. A normal single boot always
        // clears this instantly (lastBootFetchAt is long in the past), so
        // this only ever bites during a rapid crash-restart loop.
        this.tuyaPollState = this.loadTuyaPollState();
        const sinceLastBootFetch = Date.now() - (this.tuyaPollState.lastBootFetchAt || 0);
        const bootFetchDelayMs = Math.max(0, TUYA_BOOT_FETCH_MIN_SPACING_MS - sinceLastBootFetch);
        if (bootFetchDelayMs > 0) {
            console.warn(`[Nexus Station][Tuya] Last boot fetch was only ${Math.round(sinceLastBootFetch / 1000)}s ago - delaying this one ${Math.round(bootFetchDelayMs / 1000)}s (crash-loop guard).`);
        }
        setTimeout(() => {
            this.tuyaPollState.lastBootFetchAt = Date.now();
            this.saveTuyaPollState();
            this.startTuyaPolling();
        }, bootFetchDelayMs);
    },

    /**
     * Merges a reading from a local source (rtl_433 or the console) into
     * stationCache. Only non-null fields are copied, so each source keeps
     * the fields only the other one has (rtl_433: rain; console: indoor
     * temp/humidity and pressure), and for the shared fields the latest
     * reading wins - by definition the freshest. `outdoor` is false for a
     * console push while it has lost the outdoor unit: its indoor values
     * are still merged, but it doesn't count as a live station reading.
     */
    applyLocalStationReading: function(reading, source, outdoor) {
        const merged = { ...this.stationCache };
        for (const [k, v] of Object.entries(reading)) {
            if (v != null && k !== "lastUpdated" && k !== "sensorOnline") merged[k] = v;
        }
        if (outdoor) {
            const now = Date.now();
            if (!this.rtlConfirmed) {
                console.log(`[Nexus Station] ${source} confirmed reporting - local station data is live.`);
                this.rtlConfirmed = true;
            }
            this.lastLocalReadingAt[source] = now;
            this.lastRtlReadingAt = now; // "newest local reading", read by the Tuya watchdog
            this.lastLocalSource = source;
            merged.lastUpdated = now;
            merged.sensorOnline = true;
            if (this.tuyaRunning) this.stopTuyaPolling();
        }
        this.stationCache = merged;
        if (outdoor) this.recordStationSnapshot(this.stationCache);
        this.broadcastStationData();
    },

    // True if `source` sent an outdoor reading within its own stale window.
    localStationFresh: function(source) {
        const at = this.lastLocalReadingAt && this.lastLocalReadingAt[source];
        if (at == null) return false;
        const windowMs = source === "console" ? 150 * 1000 : 90 * 1000;
        return Date.now() - at < windowMs;
    },

    /**
     * Subscribes to the console's LAN feed (vevor_console/json, published
     * by vevor-console.service on this Pi) - see lib/ConsoleMqttClient.js.
     * Uses the same local broker as the lightning sensor unless
     * CONSOLE_MQTT_URL is set; CONSOLE_MQTT_ENABLED=false turns it off.
     */
    startConsoleWeatherClient: function() {
        const env = this.parseEnvFile();
        if (String(env.CONSOLE_MQTT_ENABLED).toLowerCase() === "false") return;
        const url = env.CONSOLE_MQTT_URL || env.LIGHTNING_MQTT_URL || "mqtt://127.0.0.1:1883";
        this.consoleClient = new ConsoleMqttClient({ url });
        this.consoleClient.onUpdate = (reading, outdoor) => this.applyLocalStationReading(reading, "console", outdoor);
        this.consoleClient.onStale = () => {
            if (!this.rtlConfirmed) return;
            if (this.localStationFresh("rtl_433")) return; // rtl_433 is still covering
            console.warn("[Nexus Station] console has gone quiet and rtl_433 is silent too - marking station data offline.");
            this.stationCache = { ...this.stationCache, sensorOnline: false };
            this.broadcastStationData();
        };
        this.consoleClient.start();
    },

    /**
     * Reads rtl_433 spawn settings from .env and starts the near-real-time
     * station poller. RTL433_COMMAND/RTL433_ARGS let this be overridden
     * per-deployment (e.g. a `docker run ...` wrapper) without code
     * changes - see lib/RtlWeatherClient.js for why that matters. Missing
     * env vars just fall back to the plain `rtl_433 -f 915M -F json`
     * invocation that was confirmed working during testing.
     * RTL433_ENABLED=false turns it off on boxes with no SDR dongle.
     */
    startRtlWeatherClient: function() {
        const env = this.parseEnvFile();
        if (String(env.RTL433_ENABLED).toLowerCase() === "false") return;
        const command = env.RTL433_COMMAND || "rtl_433";
        const args = env.RTL433_ARGS
            ? env.RTL433_ARGS.split(" ").filter(Boolean)
            : ["-f", env.RTL433_FREQUENCY || "915M", "-F", "json"];
        const deviceId = env.RTL433_DEVICE_ID ? parseInt(env.RTL433_DEVICE_ID, 10) : null;

        this.rtlClient = new RtlWeatherClient({ command, args, deviceId });

        this.rtlClient.onUpdate = (reading) => this.applyLocalStationReading(reading, "rtl_433", true);

        // Fires when rtl_433 has gone staleTimeoutMs without a decoded
        // reading - either the process is crash-looping or the physical
        // sensor itself has gone quiet (dead battery, out of RF range),
        // neither of which the hardcoded sensorOnline:true on every
        // reading would ever surface on its own. Guarded by rtlConfirmed
        // the same way onUpdate is, so a never-yet-confirmed rtl_433
        // client can't stomp on a healthy Tuya-sourced stationCache.
        this.rtlClient.onStale = () => {
            if (!this.rtlConfirmed) return;
            if (this.localStationFresh("console")) return; // the console is still covering
            console.warn("[Nexus Station] rtl_433 has gone quiet - marking station data offline until it reports again.");
            this.stationCache = { ...this.stationCache, sensorOnline: false };
            this.broadcastStationData();
        };

        // Ecowitt WH31 fridge/freezer sensors ride the same rtl_433 stream
        // as the Vevor-7in1 station - see RtlWeatherClient's separate
        // onFridgeSensorUpdate callback, added in parallel with onUpdate/
        // onStale above rather than touching either of them.
        this.rtlClient.onFridgeSensorUpdate = (msg) => this.handleFridgeSensorReading(msg);

        this.rtlClient.start();

        // Fridge/freezer channels have no per-reading watchdog like the
        // Vevor station's onStale above - handleFridgeSensorReading only
        // runs when a reading actually arrives, so a channel that goes
        // silent while latched (dead WH31 battery, out of RF range) would
        // otherwise stay latched forever with the frontend frozen on its
        // last-known reading. This sweep re-broadcasts both fridge
        // notifications on a timer instead, purely so their staleness
        // (broadcastFridgeAlerts' own `stale` flag, and FridgeTempsCard/
        // FridgeAlertChartCard's client-side isChannelStale() reading
        // broadcastFridgeHistory's lastUpdated) actually reaches the
        // frontend when nothing else would trigger a fresh push.
        this.fridgeStaleSweepTimer = setInterval(() => {
            this.broadcastFridgeAlerts();
            this.broadcastFridgeHistory();
        }, 60 * 1000);
    },

    // ---------- fridge/freezer temperature alerting ----------
    //
    // Badge/notification-tier only (not the full-screen AlertCard/workspace
    // treatment tornado warnings get) - this develops over hours, not
    // minutes, so a latched badge plus a one-time push notification is
    // enough. See FRIDGE_FREEZER_CHANNELS above for the per-channel
    // threshold/debounce table.

    /**
     * Called for every decoded WH31 reading on any channel. Tracks how long
     * a channel has been continuously over/under its threshold and latches
     * (or clears) the alert once the relevant debounce window elapses -
     * a single reading dipping back under threshold does NOT clear an
     * active latch on its own, only a sustained run of under-threshold
     * readings does (same debounce window, reused as the clear-side
     * hysteresis).
     */
    handleFridgeSensorReading: function(msg) {
        const config = FRIDGE_FREEZER_CHANNELS[msg.channel];
        if (!config) return; // unmapped channel (e.g. channel 5) - not alerted on

        if (msg.temperature_C == null) return;
        const tempF = (msg.temperature_C * 9) / 5 + 32;
        const now = Date.now();

        if (!this.fridgeAlertState[msg.channel]) {
            this.fridgeAlertState[msg.channel] = { overSince: null, underSince: null, latched: false, latchedAt: null };
        }
        const state = this.fridgeAlertState[msg.channel];
        state.lastTempF = tempF;
        state.lastUpdated = now;

        const isOver = tempF > config.thresholdF;

        if (isOver) {
            state.underSince = null;
            if (state.overSince == null) state.overSince = now;

            if (!state.latched && (now - state.overSince) >= config.debounceMs) {
                state.latched = true;
                state.latchedAt = now;
                console.warn(`[Nexus Fridge Alert] ${config.location} latched: ${tempF.toFixed(1)}°F (threshold ${config.thresholdF}°F)`);
                this.sendFridgeAlertPush(config.location, tempF, config.thresholdF);
            }
        } else {
            state.overSince = null;
            if (state.latched) {
                if (state.underSince == null) state.underSince = now;

                if ((now - state.underSince) >= config.debounceMs) {
                    state.latched = false;
                    state.latchedAt = null;
                    state.underSince = null;
                    console.log(`[Nexus Fridge Alert] ${config.location} cleared: back under ${config.thresholdF}°F for ${Math.round(config.debounceMs / 60000)} min.`);
                }
            }
        }

        this.recordFridgeSnapshot(msg.channel, tempF);
        this.broadcastFridgeAlerts();
        this.broadcastFridgeHistory();
    },

    /**
     * One-time push on first latch only (handleFridgeSensorReading only
     * calls this the instant state.latched flips false -> true, never on
     * subsequent readings while still latched).
     */
    sendFridgeAlertPush: async function(location, tempF, thresholdF) {
        const env = this.parseEnvFile();
        const host = env.FRIDGE_NTFY_HOST || "835alert.work";
        const topic = env.FRIDGE_NTFY_TOPIC || "freezer-alerts";
        const token = env.FRIDGE_NTFY_TOKEN;
        const message = `${location} is at ${Math.round(tempF)}°F (above ${thresholdF}°F threshold)`;

        if (!token) {
            console.error("[Nexus Fridge Alert] ntfy push skipped: FRIDGE_NTFY_TOKEN is not set in config/.env");
            return;
        }

        try {
            const response = await fetch(`https://${host}/${topic}`, {
                method: "POST",
                headers: {
                    "Content-Type": "text/plain",
                    "Authorization": `Bearer ${token}`
                },
                body: message
            });
            if (!response.ok) throw new Error(`ntfy returned status ${response.status}`);
            console.log(`[Nexus Fridge Alert] ntfy push sent: ${message}`);
        } catch (error) {
            console.error("[Nexus Fridge Alert] ntfy push failed:", error.message);
        }
    },

    /**
     * One push per storm (see the 30 min cooldown in startLightningSensor's
     * onStrike handler) rather than one per strike.
     */
    sendLightningAlertPush: async function(event) {
        const env = this.parseEnvFile();
        const host = env.LIGHTNING_NTFY_HOST || env.FRIDGE_NTFY_HOST || "835alert.work";
        const topic = env.LIGHTNING_NTFY_TOPIC || "lightning-alerts";
        const token = env.LIGHTNING_NTFY_TOKEN;
        const message = event.distance_km != null
            ? `Lightning detected ~${event.distance_km}km away (node "${event.node}")`
            : `Lightning detected nearby - distance unavailable (node "${event.node}")`;

        if (!token) {
            console.error("[Nexus Lightning] ntfy push skipped: LIGHTNING_NTFY_TOKEN is not set in config/.env");
            return;
        }

        try {
            const response = await fetch(`https://${host}/${topic}`, {
                method: "POST",
                headers: {
                    "Content-Type": "text/plain",
                    "Authorization": `Bearer ${token}`
                },
                body: message
            });
            if (!response.ok) throw new Error(`ntfy returned status ${response.status}`);
            console.log(`[Nexus Lightning] ntfy push sent: ${message}`);
        } catch (error) {
            console.error("[Nexus Lightning] ntfy push failed:", error.message);
        }
    },

    /**
     * Sends the frontend every currently-latched channel. Called on every
     * fresh reading (cheap, in-process) as well as once on NEXUS_INIT so a
     * freshly-loaded/reloaded frontend replays whatever's already latched
     * instead of waiting for the next sensor reading to find out, and on
     * a fridgeStaleSweepTimer tick (see startWeatherStationClients) so a
     * channel that's gone silent mid-latch still gets its `stale` flag
     * pushed out - without that timer, a dead sensor would leave the
     * frontend frozen on the last reading it ever heard, forever, since
     * nothing else would trigger a re-broadcast for that channel again.
     */
    broadcastFridgeAlerts: function() {
        const now = Date.now();
        const activeAlerts = Object.keys(this.fridgeAlertState)
            .filter(channel => this.fridgeAlertState[channel].latched)
            .map(channel => {
                const state = this.fridgeAlertState[channel];
                const config = FRIDGE_FREEZER_CHANNELS[channel];
                return {
                    channel: parseInt(channel, 10),
                    location: config.location,
                    thresholdF: config.thresholdF,
                    currentTempF: state.lastTempF,
                    latchedAt: state.latchedAt,
                    lastUpdated: state.lastUpdated ?? null,
                    stale: state.lastUpdated != null && (now - state.lastUpdated) > FRIDGE_STALE_MS
                };
            });

        this.sendSocketNotification("NEXUS_FRIDGE_ALERTS", activeAlerts);
    },

    // ---------- fridge/freezer 24h temp history ----------
    //
    // Same persisted-sparse-sample pattern as stationHistory.json's
    // tempHistory (see recordStationSnapshot below), just keyed per
    // channel instead of a single outdoor sensor.

    loadFridgeHistory: function() {
        const historyPath = path.join(this.configPath, "fridgeHistory.json");
        const empty = {};
        if (!fs.existsSync(historyPath)) return empty;
        try {
            const parsed = JSON.parse(fs.readFileSync(historyPath, "utf-8"));
            return (parsed && typeof parsed === "object") ? parsed : empty;
        } catch (error) {
            console.error("[Nexus Fridge History] Failed to read fridgeHistory.json, starting fresh:", error.message);
            return empty;
        }
    },

    saveFridgeHistory: function() {
        const historyPath = path.join(this.configPath, "fridgeHistory.json");
        try {
            fs.writeFileSync(historyPath, JSON.stringify(this.fridgeHistoryData, null, 2), "utf-8");
        } catch (error) {
            console.error("[Nexus Fridge History] Failed to write fridgeHistory.json:", error.message);
        }
    },

    /**
     * Called for every decoded WH31 reading on a mapped channel (from
     * handleFridgeSensorReading, right alongside the latch logic above).
     * Same ~5min sparse sampling / 24h pruning as recordStationSnapshot.
     */
    recordFridgeSnapshot: function(channel, tempF) {
        const now = Date.now();
        if (!this.fridgeHistoryData[channel]) this.fridgeHistoryData[channel] = [];
        const history = this.fridgeHistoryData[channel];

        const lastSample = history[history.length - 1];
        if (!lastSample || (now - lastSample.t) >= 5 * 60 * 1000) {
            history.push({ t: now, tempF: tempF });
            const cutoff = now - 24 * 60 * 60 * 1000;
            this.fridgeHistoryData[channel] = history.filter(entry => entry.t >= cutoff);
            this.saveFridgeHistory();
        }
    },

    /**
     * Sends the frontend all 4 mapped channels (unlike broadcastFridgeAlerts
     * above, which only sends currently-latched ones) - the deep-dive
     * FridgeTempsCard shows every sensor's graph regardless of alert state,
     * not just the ones currently out of range.
     */
    broadcastFridgeHistory: function() {
        const channels = Object.keys(FRIDGE_FREEZER_CHANNELS).map(channel => {
            const config = FRIDGE_FREEZER_CHANNELS[channel];
            const state = this.fridgeAlertState[channel] || {};
            return {
                channel: parseInt(channel, 10),
                location: config.location,
                thresholdF: config.thresholdF,
                currentTempF: state.lastTempF ?? null,
                lastUpdated: state.lastUpdated ?? null,
                latched: !!state.latched,
                history: this.fridgeHistoryData[channel] || []
            };
        });

        this.sendSocketNotification("NEXUS_FRIDGE_HISTORY", channels);
    },

    // ---------- station history / daily high-low / rain-since-midnight ----------
    //
    // stationCache itself only ever holds the latest reading (see the
    // comment above its definition) - none of dailyHighF/dailyLowF/
    // rainTodayIn/pressureTrend/tempHistory below can be derived from that
    // alone, so this small persisted file is the only place any of that
    // history lives. Mirrors the loadPredictions()/savePredictions()
    // pattern already used for travel.json.

    // Tracks only the timestamp of the last attempted boot-time Tuya fetch -
    // see TUYA_BOOT_FETCH_MIN_SPACING_MS above for why this exists. Mirrors
    // the loadStationHistory()/saveStationHistory() pattern below.
    loadTuyaPollState: function() {
        const statePath = path.join(this.configPath, "tuyaPollState.json");
        if (!fs.existsSync(statePath)) return { lastBootFetchAt: null };
        try {
            const parsed = JSON.parse(fs.readFileSync(statePath, "utf-8"));
            return { lastBootFetchAt: parsed.lastBootFetchAt ?? null };
        } catch (error) {
            console.error("[Nexus Station][Tuya] Failed to read tuyaPollState.json, starting fresh:", error.message);
            return { lastBootFetchAt: null };
        }
    },

    saveTuyaPollState: function() {
        const statePath = path.join(this.configPath, "tuyaPollState.json");
        try {
            fs.writeFileSync(statePath, JSON.stringify(this.tuyaPollState, null, 2), "utf-8");
        } catch (error) {
            console.error("[Nexus Station][Tuya] Failed to write tuyaPollState.json:", error.message);
        }
    },

    loadStationHistory: function() {
        const historyPath = path.join(this.configPath, "stationHistory.json");
        const empty = { history: [], daily: { date: null, highF: null, lowF: null, rainBaselineMm: null } };
        if (!fs.existsSync(historyPath)) return empty;
        try {
            const parsed = JSON.parse(fs.readFileSync(historyPath, "utf-8"));
            return {
                history: Array.isArray(parsed.history) ? parsed.history : [],
                daily: parsed.daily || empty.daily
            };
        } catch (error) {
            console.error("[Nexus Station History] Failed to read stationHistory.json, starting fresh:", error.message);
            return empty;
        }
    },

    saveStationHistory: function() {
        const historyPath = path.join(this.configPath, "stationHistory.json");
        try {
            fs.writeFileSync(historyPath, JSON.stringify(this.stationHistoryData, null, 2), "utf-8");
        } catch (error) {
            console.error("[Nexus Station History] Failed to write stationHistory.json:", error.message);
        }
    },

    /**
     * Called on every fresh station reading (Tuya or rtl_433). Updates the
     * persisted daily high/low + rain-since-midnight baseline, and appends
     * a sparse (~5min) history sample used for the temp sparkline and
     * pressure trend arrow. `reading` should be the full merged
     * stationCache, not a raw per-source partial reading - e.g.
     * pressureInHg only ever comes from Tuya and needs to be present here
     * even when rtl_433 is the source that triggered this call.
     */
    recordStationSnapshot: function(reading) {
        const now = Date.now();
        const today = localDateString();
        const data = this.stationHistoryData;
        let changed = false;

        if (data.daily.date !== today) {
            // New day (or first run ever) - reset high/low. rainBaselineMm
            // deliberately left null here even if this reading has one -
            // the lazy-capture check below handles setting it, so a
            // rollover and a "today already started but no rain_mm-bearing
            // reading has arrived yet" restart both funnel through the
            // same logic.
            data.daily = { date: today, highF: reading.outdoorTempF ?? null, lowF: reading.outdoorTempF ?? null, rainBaselineMm: null };
            changed = true;
        } else if (reading.outdoorTempF != null) {
            if (data.daily.highF == null || reading.outdoorTempF > data.daily.highF) { data.daily.highF = reading.outdoorTempF; changed = true; }
            if (data.daily.lowF == null || reading.outdoorTempF < data.daily.lowF) { data.daily.lowF = reading.outdoorTempF; changed = true; }
        }

        if (reading.rainMm != null) {
            if (data.daily.rainBaselineMm == null) {
                // Lazy capture: rain_mm is rtl_433-only (Tuya never reports
                // it), so the day may run for a while - after a rollover,
                // or after a restart that lost yesterday's in-memory state
                // - before a reading with rain_mm actually arrives. Capture
                // the baseline the moment one does, whatever time that is.
                data.daily.rainBaselineMm = reading.rainMm;
                changed = true;
            } else if (reading.rainMm < data.daily.rainBaselineMm) {
                // The sensor's own cumulative tip counter went backwards -
                // it got reset (battery change, firmware reset, etc.)
                // somewhere since the baseline was captured. Can't know
                // exactly when, so treat the current raw value as the
                // count since that (unknown) reset point, and rebase to 0
                // so today's total stays sane instead of going negative.
                console.warn(`[Nexus Station History] rain_mm counter went backwards (${reading.rainMm} < baseline ${data.daily.rainBaselineMm}) - assuming a counter reset and rebasing.`);
                data.daily.rainBaselineMm = 0;
                changed = true;
            }
        }

        // Sparse sampling - one entry per ~5 minutes is plenty for a
        // sparkline/trend arrow and keeps the persisted file small.
        const lastSample = data.history[data.history.length - 1];
        if (!lastSample || (now - lastSample.t) >= 5 * 60 * 1000) {
            data.history.push({ t: now, outdoorTempF: reading.outdoorTempF ?? null, pressureInHg: reading.pressureInHg ?? null });
            const cutoff = now - 24 * 60 * 60 * 1000;
            data.history = data.history.filter(entry => entry.t >= cutoff);
            changed = true;
        }

        if (changed) this.saveStationHistory();
    },

    /**
     * Derives the extra "meteorologist" fields for the Weather Station
     * card from current stationCache + persisted history/daily state.
     * Pure/read-only (no side effects, no persistence - all mutation
     * happens in recordStationSnapshot above) so it's safe to call on
     * every broadcast, including ones not triggered by a fresh reading
     * (e.g. the rtl_433 onStale handler, or NEXUS_INIT's replay).
     */
    computeStationExtras: function() {
        const data = this.stationHistoryData;
        const daily = data.daily || {};

        let rainTodayIn = null;
        if (daily.rainBaselineMm != null && this.stationCache.rainMm != null) {
            const diffMm = Math.max(0, this.stationCache.rainMm - daily.rainBaselineMm);
            rainTodayIn = diffMm * 0.0393701;
        }

        // 3-hour pressure trend - a classic meteorologist detail. Needs a
        // history sample from roughly 3 hours ago; falls back to the
        // oldest available sample if history is shorter than that so the
        // trend still shows *something* rather than nothing for the first
        // few hours after a restart. Thresholds are a starting point, not
        // a meteorological standard - worth tuning once there's real data
        // to watch it against.
        let pressureTrend = null;
        const currentPressure = this.stationCache.pressureInHg;
        if (currentPressure != null && data.history.length > 0) {
            const threeHoursAgo = Date.now() - 3 * 60 * 60 * 1000;
            const past = data.history.find(entry => entry.t >= threeHoursAgo && entry.pressureInHg != null)
                || data.history.find(entry => entry.pressureInHg != null);
            if (past) {
                const deltaInHg = currentPressure - past.pressureInHg;
                let direction = "steady";
                if (deltaInHg >= 0.05) direction = "rising";
                else if (deltaInHg <= -0.05) direction = "falling";
                pressureTrend = { direction, deltaInHg };
            }
        }

        return {
            dailyHighF: daily.highF ?? null,
            dailyLowF: daily.lowF ?? null,
            rainTodayIn: rainTodayIn,
            pressureTrend: pressureTrend,
            tempHistory: data.history.map(entry => ({ t: entry.t, outdoorTempF: entry.outdoorTempF }))
        };
    },

    // Single point every station-data broadcast goes through, so
    // WeatherStationCard's extra fields ride along on the exact same
    // notification WeatherCard/ForecastCard already consume (they simply
    // ignore fields they don't destructure) rather than needing a second
    // notification type.
    broadcastStationData: function() {
        this.sendSocketNotification("NEXUS_STATION_DATA", {
            ...this.stationCache,
            ...this.computeStationExtras(),
            // Reflects which source is live right now, not merely whether
            // rtl_433 has ever reported - during a failover rtlConfirmed is
            // still true but Tuya is the one supplying these numbers.
            stationSource: this.tuyaRunning ? "tuya" : (this.lastLocalSource || "rtl_433")
        });
    },

    socketNotificationReceived: async function(notification, payload) {
        switch (notification) {
            case "NEXUS_INIT":
                this.loadAllConfigurations();
                this.sendSocketNotification("NEXUS_AURORA_DATA", this.auroraCache);
                this.sendSocketNotification("NEXUS_LIGHTNING_UPDATE", this.lightningCache);
                this.sendSocketNotification("NEXUS_LIGHTNING_STRIKE", this.lightningStrikeCache);
                this.broadcastStationData();
                this.broadcastFridgeAlerts();
                this.broadcastFridgeHistory();
                break;
            case "GET_NEXUS_WEATHER":
                await this.handleWeatherFetch(payload);
                break;

            case "EMERGENCY_TV_WAKE":
                this.executeSafetyOverride(payload);
                break;

            case "GET_IMMICH_PHOTOS":
                await this.handleImmichFetch();
                break;

            case "GET_TRAVEL_TIMES":
                await this.handleTravelFetch(payload);
                break;

            case "SYNC_CALENDAR_LOCATIONS":
                this.calendarLocations = payload || [];
                break;

            default:
                break;
        }
    },

    /**
     * Gathers all local config JSON structures and private secrets, 
     * broadcasting them to the frontend to boot the workspaces.
     */
    loadAllConfigurations: function() {
        try {
            const modesPath = path.join(this.configPath, "modes.json");
            const modes = fs.existsSync(modesPath) ? JSON.parse(fs.readFileSync(modesPath, "utf8")) : {};

            const dashboardPath = path.join(this.configPath, "dashboard.json");
            const dashboard = fs.existsSync(dashboardPath) ? JSON.parse(fs.readFileSync(dashboardPath, "utf8")) : {};

            const weatherConfigPath = path.join(this.configPath, "weather.json");
            const weather = fs.existsSync(weatherConfigPath) ? JSON.parse(fs.readFileSync(weatherConfigPath, "utf8")) : {};

            const envSecrets = this.parseEnvFile();

            this.sendSocketNotification("NEXUS_CONFIG_LOADED", {
                modes: modes,
                dashboard: dashboard,
                weather: weather,
                env: envSecrets
            });
        } catch (error) {
            console.error("[Nexus Helper] Configuration reading error:", error.message);
        }
    },

    /**
     * Performs standard coordinate queries to the National Weather Service API
     */
    handleWeatherFetch: async function(payload) {
        const env = this.parseEnvFile();
        const lat = env.LATITUDE || payload.latitude;
        const lon = env.LONGITUDE || payload.longitude;

        if (!lat || !lon) {
            this.sendSocketNotification("NEXUS_WEATHER_ERROR", { message: "GPS Coordinates missing." });
            return;
        }

        try {
            const pointsUrl = `https://api.weather.gov/points/${lat},${lon}`;
            const pointsResponse = await fetch(pointsUrl, {
                headers: { "User-Agent": "MagicMirrorNexusDashboard/1.0 (ken@magic-mirror)" }
            });

            if (!pointsResponse.ok) throw new Error("Could not fetch NWS points data.");
            const pointsData = await pointsResponse.json();

            const forecastGridUrl = pointsData.properties.forecast;
            const forecastHourlyUrl = pointsData.properties.forecastHourly;
            const alertsUrl = `https://api.weather.gov/alerts/active?point=${lat},${lon}`;

            // USNO wants date + a local UTC-offset (in hours, east-positive) rather
            // than a timezone name. getTimezoneOffset() is minutes-west-of-UTC, so
            // negating and converting to hours gives exactly that — and since it's
            // read fresh "now" it already accounts for whether DST is active today.
            const now = new Date();
            const astroDate = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
            const tzOffset = -(now.getTimezoneOffset() / 60);
            const astronomyUrl = `https://aa.usno.navy.mil/api/rstt/oneday?date=${astroDate}&coords=${lat},${lon}&tz=${tzOffset}`;

            const [forecastRes, hourlyRes, alertsRes, astronomyRes] = await Promise.all([
                fetch(forecastGridUrl, { headers: { "User-Agent": "MagicMirrorNexusDashboard/1.0" } }),
                fetch(forecastHourlyUrl, { headers: { "User-Agent": "MagicMirrorNexusDashboard/1.0" } }),
                fetch(alertsUrl, { headers: { "User-Agent": "MagicMirrorNexusDashboard/1.0" } }),
                // USNO is optional (sun/moon times only). It has gone down for
                // days at a time (2026-11-29: connect timeouts for everyone), and
                // inside Promise.all one rejected fetch threw away the whole NWS
                // forecast. Short timeout + swallow the error so it degrades to null.
                fetch(astronomyUrl, { headers: { "User-Agent": "MagicMirrorNexusDashboard/1.0" }, signal: AbortSignal.timeout(8000) })
                    .catch((err) => { console.warn("[Nexus Helper] USNO astronomy unavailable:", err.cause?.code || err.message); return { ok: false }; })
            ]);

            const forecastData = forecastRes.ok ? await forecastRes.json() : null;
            const hourlyData = hourlyRes.ok ? await hourlyRes.json() : null;
            const alertsData = alertsRes.ok ? await alertsRes.json() : null;
            const astronomyData = astronomyRes.ok ? await astronomyRes.json() : null;

            // Pull just the fields the Forecast card actually shows out of USNO's
            // fuller GeoJSON response (moondata/sundata each list several
            // phenomena — twilight times, transit, etc. — we only want rise/set).
            let astronomy = null;
            const usnoDay = astronomyData?.properties?.data;
            if (usnoDay) {
                const findPhen = (list, phen) => (list || []).find(item => item.phen === phen)?.time || null;
                astronomy = {
                    moonPhase: usnoDay.curphase || null,
                    moonIllumination: usnoDay.fracillum || null,
                    moonrise: findPhen(usnoDay.moondata, "Rise"),
                    moonset: findPhen(usnoDay.moondata, "Set"),
                    sunrise: findPhen(usnoDay.sundata, "Rise"),
                    sunset: findPhen(usnoDay.sundata, "Set")
                };
            }

            let activeAlert = null;
            // Every currently-active WATCH, one entry per distinct hazard icon
            // (a "Severe Thunderstorm Watch" and a "Tornado Watch" both active
            // at once produces two badges; two differently-worded watches that
            // both map to the same icon collapse into one). This is deliberately
            // separate from the best/activeAlert logic below, which stays
            // focused on picking the single highest-severity item for AlertCard
            // and the workspace-switch automation - Warnings are not included
            // here on purpose, since a Warning already gets the full-screen
            // AlertCard/workspace treatment and doesn't need a small badge too.
            const activeWatches = [];
            if (alertsData && alertsData.features && alertsData.features.length > 0) {
                // Scan every active alert for this point rather than trusting
                // features[0] — NWS does not guarantee severity ordering, and
                // it's common to have a Watch AND a Warning active for the
                // same point simultaneously. Picking the wrong one here means
                // a real Warning could go completely unreported.
                const severityWeight = { Extreme: 4, Severe: 3, Moderate: 2, Minor: 1, Unknown: 0 };
                const typeWeight = { WARNING: 20, WATCH: 10, ADVISORY: 0 };

                let best = null;
                let bestScore = -1;
                const seenWatchIcons = new Set();

                alertsData.features.forEach(feature => {
                    const props = feature.properties;
                    const eventName = (props.event || "").toLowerCase();

                    let alertType = "ADVISORY";
                    if (eventName.includes("warning")) alertType = "WARNING";
                    else if (eventName.includes("watch")) alertType = "WATCH";

                    const score = (typeWeight[alertType] || 0) + (severityWeight[props.severity] || 0);
                    if (score > bestScore) {
                        bestScore = score;
                        best = {
                            title: props.event,
                            type: alertType,
                            description: props.description,
                            instruction: props.instruction
                        };
                    }

                    if (alertType === "WATCH") {
                        const iconKey = resolveWatchIcon(props.event || "");
                        if (!seenWatchIcons.has(iconKey)) {
                            seenWatchIcons.add(iconKey);
                            activeWatches.push({ title: props.event, icon: iconKey });
                        }
                    }
                });

                activeAlert = best;
            }

            this.sendSocketNotification("NEXUS_WEATHER_DATA", {
                forecast: forecastData ? forecastData.properties.periods : [],
                // Daily-aggregated forecast (one entry per calendar day, with high/low
                // and a NOAA icon URL) built by lib/formatter.js's formatDaily(), which
                // merges each day's daytime/nighttime periods into a single entry.
                // Still used by ForecastCard on the dedicated Forecast workspace.
                daily: forecastData ? formatter.formatDaily(forecastData.properties.periods) : [],
                // Rolling 24h hourly forecast, bucketed into 3-hour groups - what
                // WeatherCard's Home strip uses now instead of daily.
                hourly: hourlyData ? formatHourlyBuckets(hourlyData.properties.periods) : [],
                activeAlert: activeAlert,
                activeWatches: activeWatches,
                astronomy: astronomy
            });

        } catch (error) {
            console.error("[Nexus Helper] Weather fetch failure:", error.message);
            this.sendSocketNotification("NEXUS_WEATHER_ERROR", { message: error.message });
        }
    },

/**
 * Cheap always-on check: NOAA's planetary K-index, a single 0-9 number
 * updated roughly every 3 hours. Only when it crosses the configured
 * threshold do we bother pulling the much heavier OVATION grid.
 */
runAuroraCheck: async function() {
    try {
        const kpResponse = await fetch("https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json", {
            headers: { "User-Agent": "MagicMirrorNexusDashboard/1.0" }
        });
        if (!kpResponse.ok) throw new Error("Kp index fetch failed");
        const kpRows = await kpResponse.json();

        // Row 0 is the header ["time_tag","Kp","a_running","station_count"] -
        // the most recent reading is always the last row.

            const latestRow = kpRows[kpRows.length - 1];
            const kpValue = parseFloat(latestRow.Kp);
        const env = this.parseEnvFile();
        const threshold = parseFloat(env.AURORA_KP_THRESHOLD || "6");
        console.log(`[Nexus Aurora] Checked: Kp=${kpValue} (threshold=${threshold})`);

        if (Number.isNaN(kpValue) || kpValue < threshold) {
            this.auroraCache = {
                badgeVisible: false,
                kpValue: Number.isNaN(kpValue) ? null : kpValue,
                probability: null,
                updatedAt: new Date().toISOString()
            };
            this.sendSocketNotification("NEXUS_AURORA_DATA", this.auroraCache);
            return;
        }

        // Kp is high enough to be worth checking our actual location.
        const lat = parseFloat(env.LATITUDE);
        const lon = parseFloat(env.LONGITUDE);

        const ovationResponse = await fetch("https://services.swpc.noaa.gov/json/ovation_aurora_latest.json", {
            headers: { "User-Agent": "MagicMirrorNexusDashboard/1.0" }
        });
        if (!ovationResponse.ok) throw new Error("OVATION fetch failed");
        const ovationData = await ovationResponse.json();

        const probability = this.findNearestAuroraProbability(ovationData.coordinates, lat, lon);

        this.auroraCache = {
            badgeVisible: probability !== null && probability > 0,
            kpValue: kpValue,
            probability: probability,
            updatedAt: new Date().toISOString()
        };
        this.sendSocketNotification("NEXUS_AURORA_DATA", this.auroraCache);
        console.log(`[Nexus Aurora] Kp=${kpValue} crossed threshold, OVATION probability at our location: ${probability}%`);

    } catch (error) {
        console.error("[Nexus Aurora Helper] Check failed:", error.message);
    }
},

// OVATION's grid uses 0-360 east-positive longitude, while .env's
// LONGITUDE is stored the normal -180/180 way like every other lat/lon
// in this file - convert before searching, or a Pennsylvania longitude
// like -75 will silently fail to match anything near the ~285 entries
// that actually represent it.
findNearestAuroraProbability: function(coordinates, lat, lon) {
    if (!coordinates || Number.isNaN(lat) || Number.isNaN(lon)) return null;
    const targetLon = lon < 0 ? lon + 360 : lon;

    let closest = null;
    let closestDist = Infinity;
    for (const point of coordinates) {
        const [pointLon, pointLat, value] = point;
        const dist = (pointLon - targetLon) ** 2 + (pointLat - lat) ** 2;
        if (dist < closestDist) {
            closestDist = dist;
            closest = value;
        }
    }
    return closest;
},

    /**
     * Retrieve a page of assets from Album or Library via Immich's search API.
     *
     * Immich v3 removed GET /api/assets entirely (404) and removed the
     * `assets` array from GET /api/albums/{id}'s response — both listing
     * paths now go through POST /api/search/metadata instead, optionally
     * filtered by albumIds. See: https://immich.app/blog/v3-migration
     *
     * NOTE: page is chosen at random each call rather than hard-coded to 1.
     * With a large auto-updating album (thousands of items, newest-first
     * ordering), always requesting page 1 means only ever seeing the same
     * newest ~100 photos, forever - everything older never surfaces. We
     * deliberately don't use /api/search/random for this: it's been removed
     * in recent Immich versions (404 as of v2.1.0+) and even where present
     * had an open, unfixed bug biasing results toward low asset UUIDs
     * (immich-app/immich#26049). A random page against /search/metadata
     * is slower (one extra cheap request to learn the total) but reliably
     * samples the whole album and works on any version that supports
     * albumIds filtering at all.
     */
    handleImmichFetch: async function() {
        const env = this.parseEnvFile();
        const url = env.IMMICH_URL;
        const apiKey = env.IMMICH_API_KEY;
        const albumId = env.IMMICH_ALBUM_ID;
        const pageSize = 100;

        if (!url || !apiKey) {
            this.sendSocketNotification("IMMICH_ERROR", "Missing credentials");
            return;
        }

        try {
            const headers = {
                "x-api-key": apiKey,
                "Content-Type": "application/json",
                "Accept": "application/json",
                "Connection": "close", // Force the socket to close cleanly so Node-fetch-like engines don't panic
                // Cloudflare in front of the reverse-proxied Immich instance
                // blocks Node's default fetch User-Agent as a bot - a real
                // browser UA gets through without touching the CF config.
                "User-Agent": IMMICH_FETCH_USER_AGENT
            };

            // Cheap size:1 request purely to learn the album/library's total
            // count, so we can pick a random page that actually exists.
            const countBody = { page: 1, size: 1 };
            if (albumId) {
                countBody.albumIds = [albumId];
            }

            const countResponse = await fetch(`${url}/api/search/metadata`, {
                method: "POST",
                headers,
                body: JSON.stringify(countBody)
            });

            if (!countResponse.ok) {
                throw new Error(`Immich API returned status ${countResponse.status}`);
            }

            const countData = await countResponse.json();
            const total = (countData && countData.assets && countData.assets.total) || 0;
            const totalPages = Math.max(1, Math.ceil(total / pageSize));
            const randomPage = Math.floor(Math.random() * totalPages) + 1;

            const searchBody = { page: randomPage, size: pageSize };
            if (albumId) {
                searchBody.albumIds = [albumId];
            }

            const response = await fetch(`${url}/api/search/metadata`, {
                method: "POST",
                headers,
                body: JSON.stringify(searchBody)
            });

            if (!response.ok) {
                throw new Error(`Immich API returned status ${response.status}`);
            }

            const data = await response.json();
            // Response shape: { albums: { items: [...] }, assets: { items: [...], total, nextPage } }
            const items = (data && data.assets && data.assets.items) || [];

            const photoIds = items
                .filter(asset => asset.type === "IMAGE")
                .map(asset => asset.id);

            this.sendSocketNotification("IMMICH_PHOTOS_DATA", photoIds);
        } catch (error) {
            console.error("[Nexus Immich Helper] Error:", error.message);
            this.sendSocketNotification("IMMICH_ERROR", error.message);
        }
    },

    // ---------- shared Routes API helpers (used by both the on-demand
    // GET_TRAVEL_TIMES fetch and the background prediction scheduler) ----------

    // Duration fields come back as strings like "312s" - strip the
    // trailing "s" and parse to a number of seconds.
    parseDurationSeconds: function(durationStr) {
        if (!durationStr) return null;
        const parsed = parseFloat(String(durationStr).replace("s", ""));
        return Number.isNaN(parsed) ? null : parsed;
    },

    formatDurationText: function(seconds) {
        if (seconds == null) return "N/A";
        const minutes = Math.round(seconds / 60);
        if (minutes < 60) return `${minutes} min`;
        const hours = Math.floor(minutes / 60);
        const remMinutes = minutes % 60;
        return remMinutes > 0 ? `${hours} hr ${remMinutes} min` : `${hours} hr`;
    },

    // Classifies how much worse (or not) traffic-aware duration is versus
    // the typical no-traffic baseline. Thresholds are a starting point, not
    // a Google-provided standard - tune to taste once you've watched it
    // against a few real commutes.
    classifyTraffic: function(durationSec, staticDurationSec) {
        if (durationSec == null || staticDurationSec == null || staticDurationSec === 0) return null;
        const ratio = durationSec / staticDurationSec;
        const deltaMinutes = Math.round((durationSec - staticDurationSec) / 60);
        let condition;
        if (ratio <= 1.05) condition = "light";
        else if (ratio <= 1.25) condition = "moderate";
        else condition = "heavy";
        return { condition, deltaMinutes };
    },

    formatToll: function(tollInfo) {
        const price = tollInfo?.estimatedPrice?.[0];
        if (!price) return null;
        const units = parseInt(price.units || "0", 10);
        const cents = Math.round((price.nanos || 0) / 1e7); // nanos -> hundredths
        const amount = (units + cents / 100).toFixed(2);
        return `${price.currencyCode || "$"} ${amount} toll`;
    },

    // Single shared call point for the Routes API computeRouteMatrix
    // endpoint. Returns the raw elements array Google sends back (one
    // element per origin*destination pair, tagged with destinationIndex).
    callRouteMatrix: async function(homeAddress, destinations, apiKey) {
        const requestBody = {
            origins: [{ waypoint: { address: homeAddress } }],
            destinations: destinations.map(dest => ({ waypoint: { address: dest } })),
            travelMode: "DRIVE",
            routingPreference: "TRAFFIC_AWARE_OPTIMAL",
            // No departureTime here on purpose: omitting it defaults to
            // "now" server-side. Setting it explicitly via
            // new Date().toISOString() is a race condition - by the time
            // the request reaches Google (network latency, Pi clock
            // precision), that timestamp can read as already in the
            // past, which Google rejects outright ("Timestamp must be
            // set to a future time.").
            extraComputations: ["TOLLS"]
        };

        const response = await fetch("https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-Goog-Api-Key": apiKey,
                "X-Goog-FieldMask": "originIndex,destinationIndex,status,condition,distanceMeters,duration,staticDuration,travelAdvisory.tollInfo,fallbackInfo"
            },
            body: JSON.stringify(requestBody)
        });

        if (!response.ok) {
            const errBody = await response.text().catch(() => "");
            throw new Error(`Routes API returned status ${response.status}: ${errBody.slice(0, 200)}`);
        }

        return await response.json();
    },

    /**
     * Fetches live, traffic-aware drive times from HOME_ADDRESS to both
     * configured commutes (COMMUTE_1_DEST / COMMUTE_2_DEST) plus any
     * calendar-agenda locations the front end sends over. All destinations
     * go into a single Routes API computeRouteMatrix request (one origin x N
     * destinations = N elements billed) rather than one request per
     * destination, to make the free-tier math in the Travel card's header
     * comment actually hold.
     *
     * Uses the modern Routes API (computeRouteMatrix) rather than legacy
     * Distance Matrix - same batching/billing model, but the response
     * includes both `duration` (traffic-aware) and `staticDuration` (typical,
     * no-traffic baseline) for free in the same call, which is what lets us
     * classify traffic as light/moderate/heavy without any extra requests.
     * Toll estimates (extraComputations: ["TOLLS"]) are also included at no
     * extra element cost, since they're still part of the same matrix call.
     * Fuel consumption and per-road traffic detail are deliberately NOT used
     * here - those only exist on the single-origin computeRoutes method,
     * which would mean one API call per destination instead of one call
     * covering all of them, breaking the batching this whole card is built
     * around.
     */
    handleTravelFetch: async function(payload) {
        const env = this.parseEnvFile();
        const apiKey = env.GOOGLE_MAPS_API_KEY;
        const homeAddress = env.HOME_ADDRESS;

        if (!apiKey || !homeAddress) {
            this.sendSocketNotification("TRAVEL_TIMES_ERROR", "Missing GOOGLE_MAPS_API_KEY or HOME_ADDRESS in .env");
            return;
        }

        const commuteDests = [env.COMMUTE_1_DEST, env.COMMUTE_2_DEST].filter(Boolean);
        const agendaLocations = (payload?.agendaLocations || []).map(item => item.location);

        // De-dupe in case a commute destination also happens to match an
        // agenda location string exactly - avoids billing the same element twice.
        const allDestinations = [...new Set([...commuteDests, ...agendaLocations])];

        if (allDestinations.length === 0) {
            this.sendSocketNotification("TRAVEL_TIMES_DATA", {});
            return;
        }

        try {
            const elements = await this.callRouteMatrix(homeAddress, allDestinations, apiKey);
            const results = {};

            (elements || []).forEach(el => {
                const dest = allDestinations[el.destinationIndex];
                if (!dest) return;

                if (el.condition !== "ROUTE_EXISTS" || el.status?.code) {
                    results[dest] = { status: el.status?.message || el.condition || "UNKNOWN" };
                    return;
                }

                const durationSec = this.parseDurationSeconds(el.duration);
                const staticDurationSec = this.parseDurationSeconds(el.staticDuration);
                const traffic = this.classifyTraffic(durationSec, staticDurationSec);
                const tollText = this.formatToll(el.travelAdvisory?.tollInfo);

                results[dest] = {
                    durationSec: durationSec,
                    durationText: this.formatDurationText(durationSec),
                    distanceText: el.distanceMeters
                        ? `${(el.distanceMeters / 1609.34).toFixed(1)} mi`
                        : "",
                    trafficCondition: traffic?.condition ?? null,
                    trafficDeltaMinutes: traffic?.deltaMinutes ?? null,
                    tollText: tollText,
                    // Google fell back to a non-traffic-aware estimate for
                    // this route (outage, unsupported area, etc.) - the
                    // traffic badge above is a guess, not a real read, so
                    // the front end tags it as such rather than showing it
                    // with the same confidence as a normal result.
                    isEstimate: !!el.fallbackInfo,
                    status: "OK"
                };
            });

            this.sendSocketNotification("TRAVEL_TIMES_DATA", results);
        } catch (error) {
            console.error("[Nexus Travel Helper] Routes API fetch failure:", error.message);
            this.sendSocketNotification("TRAVEL_TIMES_ERROR", error.message);
        }
    },

    // ---------- predictive appointment leave-time scheduler ----------
    //
    // The idea: for an appointment tomorrow, grab one drive-time reading at
    // roughly the same time of day today as a baseline ("normal" drive time
    // for that time slot). Then, on the day of, use that baseline to figure
    // out roughly when you'd need to leave, and take one fresh reading
    // around an hour before that estimated leave time to refine it into an
    // actual suggested leave-by time. Two extra single-destination API calls
    // per appointment (a handful of elements each), not a continuous poll -
    // this runs independent of whether Travel is ever on screen.

    loadPredictions: function() {
        const predictionsPath = path.join(this.configPath, "travel.json");
        if (!fs.existsSync(predictionsPath)) return {};
        try {
            return JSON.parse(fs.readFileSync(predictionsPath, "utf-8"));
        } catch (error) {
            console.error("[Nexus Travel Scheduler] Failed to read travel.json, starting fresh:", error.message);
            return {};
        }
    },

    savePredictions: function() {
        const predictionsPath = path.join(this.configPath, "travel.json");
        try {
            fs.writeFileSync(predictionsPath, JSON.stringify(this.travelPredictions, null, 2), "utf-8");
        } catch (error) {
            console.error("[Nexus Travel Scheduler] Failed to write travel.json:", error.message);
        }
    },

    // One single-destination lookup (1 element), used by the scheduler for
    // both the baseline and refined checks - deliberately not batched with
    // anything else, since these fire at arbitrary times unrelated to any
    // on-screen poll cycle.
    fetchSingleTravelTime: async function(homeAddress, destination, apiKey) {
        const elements = await this.callRouteMatrix(homeAddress, [destination], apiKey);
        const el = (elements || [])[0];
        if (!el || el.condition !== "ROUTE_EXISTS" || el.status?.code) {
            throw new Error(el?.status?.message || el?.condition || "No route found");
        }
        return this.parseDurationSeconds(el.duration);
    },

    runPredictionScheduler: async function() {
        const env = this.parseEnvFile();
        const apiKey = env.GOOGLE_MAPS_API_KEY;
        const homeAddress = env.HOME_ADDRESS;
        if (!apiKey || !homeAddress) return;

        const now = new Date();
        const events = this.calendarLocations || [];
        const cushionMs = 60 * 60 * 1000; // 1hr "get ready to leave" buffer, matches the design as discussed
        let changed = false;

        for (const ev of events) {
            const appointmentTime = new Date(parseInt(ev.startDate, 10));
            if (Number.isNaN(appointmentTime.getTime())) continue;

            const msUntil = appointmentTime - now;
            // Ignore anything already past, or further out than 2 days -
            // no point tracking predictions that far ahead.
            if (msUntil <= 0 || msUntil > 48 * 60 * 60 * 1000) continue;

            const key = `${ev.location}|${ev.startDate}`;
            if (!this.travelPredictions[key]) {
                this.travelPredictions[key] = {
                    eventTitle: ev.title,
                    location: ev.location,
                    appointmentTime: appointmentTime.toISOString(),
                    baselineDurationSec: null,
                    baselineCapturedAt: null,
                    refinedDurationSec: null,
                    refinedCapturedAt: null,
                    suggestedLeaveTime: null
                };
                changed = true;
            }
            const pred = this.travelPredictions[key];
            const hoursUntil = msUntil / 3600000;

            // 1. Baseline capture: one reading in the 23-25 hour window
            // before the appointment (i.e. "about a day before, same-ish
            // time"), captured once.
            if (!pred.baselineCapturedAt && hoursUntil <= 25 && hoursUntil >= 23) {
                try {
                    const durationSec = await this.fetchSingleTravelTime(homeAddress, ev.location, apiKey);
                    pred.baselineDurationSec = durationSec;
                    pred.baselineCapturedAt = now.toISOString();
                    changed = true;
                    console.log(`[Nexus Travel Scheduler] Captured baseline for "${pred.eventTitle}": ${this.formatDurationText(durationSec)}`);
                } catch (error) {
                    console.error(`[Nexus Travel Scheduler] Baseline fetch failed for "${pred.eventTitle}":`, error.message);
                }
            }

            // 2. Refined check: once a baseline exists, take one fresh
            // reading about an hour before the estimated leave time
            // (appointment time minus baseline drive time minus the get-
            // ready cushion), then compute the actual suggested leave-by
            // time from that fresh reading.
            if (pred.baselineDurationSec != null && !pred.refinedCapturedAt) {
                const estimatedLeaveTime = new Date(appointmentTime.getTime() - pred.baselineDurationSec * 1000 - cushionMs);
                const checkTime = new Date(estimatedLeaveTime.getTime() - cushionMs);

                if (now >= checkTime && now < appointmentTime) {
                    try {
                        const durationSec = await this.fetchSingleTravelTime(homeAddress, ev.location, apiKey);
                        pred.refinedDurationSec = durationSec;
                        pred.refinedCapturedAt = now.toISOString();
                        pred.suggestedLeaveTime = new Date(appointmentTime.getTime() - durationSec * 1000 - cushionMs).toISOString();
                        changed = true;
                        console.log(`[Nexus Travel Scheduler] Refined leave-by for "${pred.eventTitle}": ${pred.suggestedLeaveTime}`);
                    } catch (error) {
                        console.error(`[Nexus Travel Scheduler] Refined fetch failed for "${pred.eventTitle}":`, error.message);
                    }
                }
            }
        }

        // Clean up predictions for events that have already passed (plus a
        // few hours' grace) so travel.json doesn't grow forever.
        for (const key of Object.keys(this.travelPredictions)) {
            const pred = this.travelPredictions[key];
            if (new Date(pred.appointmentTime).getTime() < now.getTime() - 6 * 60 * 60 * 1000) {
                delete this.travelPredictions[key];
                changed = true;
            }
        }

        if (changed) {
            this.savePredictions();
            this.sendSocketNotification("TRAVEL_PREDICTIONS_DATA", this.travelPredictions);
        }
    },


    /**
     * Executes localized system hardware overrides for severe threats.
     */
    executeSafetyOverride: function(payload) {
        console.log(`[Nexus OS Automation] CRITICAL AUTOMATION ENGAGED: "${payload.title}"`);

        exec("echo 'on 0' | cec-client -s -d 1", (error) => {
            if (error) console.error("[Nexus Hardware Control] CEC TV Wake failed:", error.message);
        });

        // execFile (not exec) so payload.title - sourced from NWS alert
        // data, not something we control - can't break out of the argument
        // via quotes/backticks/shell metacharacters.
        const announcementText = `Warning: ${payload.title}. Please review instructions on dashboard immediately.`;

        // The words have to survive every possible failure of the chime, and
        // must never be said twice, so all paths funnel through one guard.
        let spoken = false;
        const speak = (why) => {
            if (spoken) return;
            spoken = true;
            console.log(`[Nexus Hardware Control] speaking warning (${why})`);
            execFile("espeak-ng", [announcementText], (error) => {
                if (error) console.warn("[Nexus Hardware Control] TTS voice engine skipped.");
            });
        };

        // alert-chime.wav is 22s of deliberately alarming tone and is the part
        // that actually wakes the house, so it is never shortened (decided
        // 2026-11-03). It used to play *under* the speech, which buried the
        // words; the warning now waits for the tone to finish. The timeout is
        // a backstop - a wedged aplay must not swallow the warning entirely.
        const chimePath = path.join(__dirname, "assets/alert-chime.wav");
        if (fs.existsSync(chimePath)) {
            exec(`aplay "${chimePath}"`, { timeout: 40000 }, (error) => {
                if (error) console.error("[Nexus Hardware Control] Audio chime play failed:", error.message);
                speak(error ? "chime failed" : "after chime");
            });
        } else {
            console.error(`[Nexus Hardware Control] chime missing at ${chimePath}`);
            speak("no chime");
        }
    }
});
