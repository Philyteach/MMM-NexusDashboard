/**
 * lib/ConsoleMqttClient.js
 *
 * Live readings from the Vevor YT60311 indoor console over the LAN, as a
 * second station source next to RtlWeatherClient. The console hears the
 * same outdoor sensor array over its own 915 MHz link, so the two sources
 * carry the same numbers; node_helper merges them by recency (whichever
 * spoke last wins), which keeps the dashboard live while either one is
 * down: the SDR missing packets or held on 433.92 MHz by the doorbell
 * gate, or the console off Wi-Fi.
 *
 * The console speaks Tuya local protocol 3.5, which no maintained Node
 * library handles, so a small Python service on this Pi does the talking:
 * ~/vevor-console/vevor_console_bridge.py (vevor-console.service). It
 * publishes one JSON object per console push (~every 40 s) on
 * "vevor_console/json", in rtl_433's field names and units:
 *   { temperature_C, humidity, wind_avg_km_h, wind_max_km_h, wind_dir_deg,
 *     light_lux, uvi, battery_ok, indoor_temperature_C, indoor_humidity,
 *     pressure_inHg (sea-level/relative, as the console shows it),
 *     time (epoch s), outdoor_online }
 * Outdoor fields are left out while the console says it has lost the
 * outdoor unit (outdoor_online false), so a reading with only indoor
 * values doesn't count as proof the outdoor sensor is alive.
 *
 * Same interface as RtlWeatherClient: assign .onUpdate / .onStale, call
 * .start().
 */

const mqtt = require("mqtt");

const KNOTS_PER_KMH = 0.539957;
const cToF = (c) => (c * 9) / 5 + 32;

class ConsoleMqttClient {
    /**
     * @param {string} url - broker URL, e.g. "mqtt://127.0.0.1:1883"
     * @param {string} topic - default "vevor_console/json"
     * @param {number} staleTimeoutMs - no outdoor reading for this long
     *   fires onStale. Default 150 s = 3 missed 40 s pushes plus margin.
     */
    constructor({ url, topic = "vevor_console/json", staleTimeoutMs = 150000 } = {}) {
        this.url = url;
        this.topic = topic;
        this.staleTimeoutMs = staleTimeoutMs;
        this.onUpdate = null;
        this.onStale = null;
        this.client = null;
        this.watchdogTimer = null;
    }

    start() {
        this.client = mqtt.connect(this.url, { reconnectPeriod: 5000 });
        this.client.on("connect", () => {
            console.log(`[Nexus Console] MQTT connected - subscribing to ${this.topic}`);
            this.client.subscribe(this.topic);
        });
        this.client.on("error", (err) => console.warn(`[Nexus Console] MQTT error: ${err.message}`));
        this.client.on("message", (topic, payload) => this._handle(payload));
        this._resetWatchdog();
    }

    stop() {
        if (this.watchdogTimer) clearTimeout(this.watchdogTimer);
        this.watchdogTimer = null;
        if (this.client) this.client.end(true);
        this.client = null;
    }

    _resetWatchdog() {
        if (this.watchdogTimer) clearTimeout(this.watchdogTimer);
        this.watchdogTimer = setTimeout(() => {
            console.warn(`[Nexus Console] No outdoor reading in ${this.staleTimeoutMs}ms`);
            if (this.onStale) this.onStale();
        }, this.staleTimeoutMs);
    }

    _handle(payload) {
        let m;
        try {
            m = JSON.parse(payload.toString());
        } catch (err) {
            return;
        }
        const outdoor = m.outdoor_online !== false && m.temperature_C != null;
        // Only fields the console actually sent; node_helper merges
        // non-null values, so anything left null keeps the other source's.
        const reading = {
            outdoorTempF: outdoor ? cToF(m.temperature_C) : null,
            outdoorHumidity: outdoor ? m.humidity ?? null : null,
            windSpeedKnots: outdoor && m.wind_avg_km_h != null ? m.wind_avg_km_h * KNOTS_PER_KMH : null,
            windGustKnots: outdoor && m.wind_max_km_h != null ? m.wind_max_km_h * KNOTS_PER_KMH : null,
            windDirDeg: outdoor ? m.wind_dir_deg ?? null : null,
            lightIntensityKlux: outdoor && m.light_lux != null ? m.light_lux / 1000 : null,
            uvIndex: outdoor ? m.uvi ?? null : null,
            batteryStatus: outdoor && m.battery_ok != null ? (m.battery_ok === 1 ? "ok" : "low") : null,
            indoorTempF: m.indoor_temperature_C != null ? cToF(m.indoor_temperature_C) : null,
            indoorHumidity: m.indoor_humidity ?? null,
            pressureInHg: m.pressure_inHg ?? null
        };
        if (this.onUpdate) this.onUpdate(reading, outdoor);
        if (outdoor) this._resetWatchdog();
    }
}

module.exports = ConsoleMqttClient;
