(() => {
    "use strict";

    const LIVE_FX_API_URL = "https://open.er-api.com/v6/latest/USD";
    const PINNED_CURRENCIES = ["USD", "INR", "EUR", "GBP", "JPY", "AED"];
    const FALLBACK_RATES = {
        USD: 1.0,
        INR: 84.5,
        EUR: 0.92,
        GBP: 0.79,
        JPY: 150.0,
        AED: 3.6725,
        AUD: 1.53,
        CAD: 1.39,
        CHF: 0.88,
        CNY: 7.24,
        SGD: 1.34,
        SAR: 3.75
    };

    const STORAGE_URL_KEY = "kiosk_admin_tunnel_url";
    const STORAGE_API_KEY = "kiosk_admin_api_key";
    const STORAGE_FX_RATES_KEY = "kiosk_cached_fx_rates";
    const STORAGE_FX_TS_KEY = "kiosk_cached_fx_timestamp";
    const STORAGE_SERIAL_TXNS_KEY = "kiosk_web_serial_transactions";
    const STORAGE_TXN_SEQ_KEY = "kiosk_web_serial_txn_seq";

    const DEFAULT_TUNNEL_URL = "http://localhost:8000";
    const DEFAULT_API_KEY = "kiosk-demo-key-2026";
    const POLL_INTERVAL_MS = 3000;
    const FETCH_TIMEOUT_MS = 7000;
    const MAX_LOG_LINES = 250;

    const usbToggleBtn = document.getElementById("usbToggleBtn");
    const syncRatesBtn = document.getElementById("syncRatesBtn");
    const tunnelUrlInput = document.getElementById("tunnelUrlInput");
    const apiKeyInput = document.getElementById("apiKeyInput");
    const connectBtn = document.getElementById("connectBtn");

    const usbStatusBadge = document.getElementById("usbStatusBadge");
    const ratesStatusBadge = document.getElementById("ratesStatusBadge");
    const apiStatusBadge = document.getElementById("apiStatusBadge");
    const browserNotice = document.getElementById("browserNotice");

    const kpiTotalTxns = document.getElementById("kpiTotalTxns");
    const kpiTotalVolumeInr = document.getElementById("kpiTotalVolumeInr");
    const kpiActiveCurrencies = document.getElementById("kpiActiveCurrencies");
    const kpiTopPair = document.getElementById("kpiTopPair");
    const kpiTopPairSub = document.getElementById("kpiTopPairSub");

    const searchInput = document.getElementById("searchInput");
    const currencyFilter = document.getElementById("currencyFilter");
    const exportCsvBtn = document.getElementById("exportCsvBtn");
    const clearHistoryBtn = document.getElementById("clearHistoryBtn");
    const transactionsBody = document.getElementById("transactionsBody");
    const footerStatus = document.getElementById("footerStatus");

    const toggleMonitorBtn = document.getElementById("toggleMonitorBtn");
    const monitorChevron = document.getElementById("monitorChevron");
    const monitorCountBadge = document.getElementById("monitorCountBadge");
    const clearMonitorBtn = document.getElementById("clearMonitorBtn");
    const serialMonitorBody = document.getElementById("serialMonitorBody");
    const serialLogOutput = document.getElementById("serialLogOutput");

    let currentRates = { ...FALLBACK_RATES };
    let localSerialTransactions = [];
    let backendTransactions = [];
    let allTransactions = [];
    let filteredTransactions = [];

    let backendConnected = false;
    let backendPollInFlight = false;
    let targetBarChart = null;
    let pairPieChart = null;
    let logCount = 0;

    // Web Serial state
    let serialPort = null;
    let keepReading = false;
    let activeReader = null;
    let activePipeClosed = null;
    let serialWriter = null;
    let writableStreamClosed = null;
    let serialWriteChain = Promise.resolve();

    function normalizeBaseUrl(raw) {
        const trimmed = (raw || "").trim();
        return trimmed ? trimmed.replace(/\/+$/, "") : DEFAULT_TUNNEL_URL;
    }

    function getBaseUrl() {
        return normalizeBaseUrl(tunnelUrlInput.value);
    }

    function getApiKey() {
        const val = (apiKeyInput.value || "").trim();
        return val || DEFAULT_API_KEY;
    }

    function setBadge(el, text, mode) {
        el.textContent = text;
        el.className = `status-badge ${mode}`;
    }

    function appendSerialLog(level, tag, message) {
        if (!serialLogOutput) {
            return;
        }
        const now = new Date();
        const pad2 = (n) => String(n).padStart(2, "0");
        const pad3 = (n) => String(n).padStart(3, "0");
        const ts = `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}.${pad3(now.getMilliseconds())}`;

        const row = document.createElement("div");
        row.className = `log-entry log-${level}`;

        const tsSpan = document.createElement("span");
        tsSpan.className = "log-ts";
        tsSpan.textContent = `[${ts}]`;

        const msgSpan = document.createElement("span");
        msgSpan.textContent = `${tag} ${message}`;

        row.appendChild(tsSpan);
        row.appendChild(msgSpan);
        serialLogOutput.appendChild(row);

        while (serialLogOutput.childElementCount > MAX_LOG_LINES) {
            serialLogOutput.removeChild(serialLogOutput.firstElementChild);
        }
        serialLogOutput.scrollTop = serialLogOutput.scrollHeight;

        logCount += 1;
        if (monitorCountBadge) {
            monitorCountBadge.textContent = String(logCount);
        }
    }

    function loadPersistedState() {
        tunnelUrlInput.value = localStorage.getItem(STORAGE_URL_KEY) || DEFAULT_TUNNEL_URL;
        apiKeyInput.value = localStorage.getItem(STORAGE_API_KEY) || DEFAULT_API_KEY;

        let loadedCached = false;
        try {
            const cachedRatesRaw = localStorage.getItem(STORAGE_FX_RATES_KEY);
            if (cachedRatesRaw) {
                const parsed = JSON.parse(cachedRatesRaw);
                if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
                    currentRates = parsed;
                    loadedCached = true;
                }
            }
        } catch (_) {
            currentRates = { ...FALLBACK_RATES };
        }

        // Seed built-in fallback table into localStorage if none exists yet so offline mode never fails.
        if (!loadedCached) {
            try {
                localStorage.setItem(STORAGE_FX_RATES_KEY, JSON.stringify(FALLBACK_RATES));
            } catch (_) {}
        }

        try {
            const txRaw = localStorage.getItem(STORAGE_SERIAL_TXNS_KEY);
            if (txRaw) {
                const parsed = JSON.parse(txRaw);
                if (Array.isArray(parsed)) {
                    localSerialTransactions = parsed;
                }
            }
        } catch (_) {
            localSerialTransactions = [];
        }
    }

    function saveConnectionSettings() {
        localStorage.setItem(STORAGE_URL_KEY, getBaseUrl());
        localStorage.setItem(STORAGE_API_KEY, getApiKey());
    }

    function saveLocalSerialTransactions() {
        localStorage.setItem(STORAGE_SERIAL_TXNS_KEY, JSON.stringify(localSerialTransactions));
    }

    function getNextTransactionId() {
        const stored = Number(localStorage.getItem(STORAGE_TXN_SEQ_KEY) || "100");
        const next = (Number.isFinite(stored) ? stored : 100) + 1;
        localStorage.setItem(STORAGE_TXN_SEQ_KEY, String(next));
        return `TXN${next}`;
    }

    function getSortedCurrencyCodes() {
        const keys = Object.keys(currentRates).filter((k) => Number(currentRates[k]) > 0);
        const keySet = new Set(keys);
        const result = [];

        for (const pinned of PINNED_CURRENCIES) {
            if (keySet.has(pinned)) {
                result.push(pinned);
                keySet.delete(pinned);
            }
        }
        const remaining = Array.from(keySet).sort();
        return result.concat(remaining);
    }

    async function fetchLiveFxRates() {
        syncRatesBtn.disabled = true;
        syncRatesBtn.textContent = "Syncing...";
        setBadge(ratesStatusBadge, "FX Rates: SYNCING", "badge-warn");

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
        try {
            const resp = await fetch(LIVE_FX_API_URL, { signal: controller.signal });
            if (!resp.ok) {
                throw new Error(`HTTP ${resp.status}`);
            }
            const data = await resp.json();
            if (!data || data.result !== "success" || !data.rates || typeof data.rates !== "object") {
                throw new Error("Unexpected response format from open.er-api.com");
            }

            const cleaned = {};
            for (const [code, val] of Object.entries(data.rates)) {
                const norm = String(code).trim().toUpperCase();
                const num = Number(val);
                if (norm.length === 3 && Number.isFinite(num) && num > 0) {
                    cleaned[norm] = num;
                }
            }
            if (Object.keys(cleaned).length === 0) {
                throw new Error("No valid currency rates returned");
            }

            currentRates = cleaned;
            localStorage.setItem(STORAGE_FX_RATES_KEY, JSON.stringify(cleaned));
            localStorage.setItem(STORAGE_FX_TS_KEY, new Date().toISOString());

            setBadge(ratesStatusBadge, `FX Rates: LIVE (${Object.keys(cleaned).length})`, "badge-ok");
            refreshMergedView();
            appendSerialLog("info", "[INFO]", `Synced ${Object.keys(cleaned).length} live USD FX rates.`);
            footerStatus.textContent = `Live FX rates updated (${Object.keys(cleaned).length} currencies via open.er-api.com).`;

            // If USB is already connected when user refreshes rates, push updated currency list to ESP32.
            if (serialPort && serialWriter) {
                await sendCurrencyListOverSerial();
            }
        } catch (err) {
            const count = Object.keys(currentRates).length;
            setBadge(ratesStatusBadge, `FX Rates: CACHED (${count})`, "badge-warn");
            appendSerialLog("warn", "[WARN]", `Offline/rate fetch skipped (${err.message}); using ${count} cached rates.`);
            footerStatus.textContent = `Using cached FX rates (${count} currencies) — live fetch skipped: ${err.message}`;
        } finally {
            clearTimeout(timer);
            syncRatesBtn.disabled = false;
            syncRatesBtn.textContent = "Sync Live Rates";
        }
    }

    // ==================== Web Serial API (ESP32 USB) ====================

    function checkWebSerialSupport() {
        if (!("serial" in navigator)) {
            browserNotice.classList.remove("hidden");
            usbToggleBtn.disabled = true;
            usbToggleBtn.title = "Web Serial API requires Google Chrome or Microsoft Edge";
            setBadge(usbStatusBadge, "USB: UNSUPPORTED BROWSER", "badge-warn");
            appendSerialLog("warn", "[WARN]", "Web Serial API is unavailable in this browser. Use Chrome or Edge.");
            return false;
        }

        navigator.serial.addEventListener("disconnect", (event) => {
            if (serialPort && event.target === serialPort) {
                appendSerialLog("err", "[USB]", "Physical USB cable unplugged.");
                cleanupSerialDisconnect("ESP32 USB cable unplugged.");
            }
        });
        return true;
    }

    async function toggleUsbConnection() {
        if (!("serial" in navigator)) {
            browserNotice.classList.remove("hidden");
            return;
        }
        if (serialPort) {
            await disconnectUSB();
            return;
        }
        await connectUSB();
    }

    async function connectUSB() {
        usbToggleBtn.disabled = true;
        setBadge(usbStatusBadge, "USB: SELECTING PORT...", "badge-warn");

        try {
            const port = await navigator.serial.requestPort();
            await port.open({
                baudRate: 115200,
                dataBits: 8,
                stopBits: 1,
                parity: "none",
                flowControl: "none"
            });

            // Prevent DTR/RTS from holding ESP32 in reset or toggling EN/BOOT unexpectedly.
            try {
                await port.setSignals({ dataTerminalReady: false, requestToSend: false });
            } catch (sigErr) {
                appendSerialLog("warn", "[USB]", `setSignals skipped by driver: ${sigErr.message}`);
            }

            serialPort = port;
            keepReading = true;
            serialWriteChain = Promise.resolve();

            const textEncoder = new TextEncoderStream();
            writableStreamClosed = textEncoder.writable.pipeTo(port.writable).catch(() => {});
            serialWriter = textEncoder.readable.getWriter();

            usbToggleBtn.textContent = "Disconnect USB";
            usbToggleBtn.classList.add("connected");
            setBadge(usbStatusBadge, "USB: CONNECTED @ 115200", "badge-ok");
            appendSerialLog("info", "[USB]", "Connected @ 115200 baud (8N1, flowControl=none, DTR/RTS=false).");
            footerStatus.textContent = "ESP32 USB Serial connected at 115200 baud. Listening for JSON requests...";

            // Start resilient reader loop (does not disconnect on transient boot/framing errors).
            readSerialLoop();

            // Give ESP32 a brief settle window after port open, then push the full sorted currency list.
            setTimeout(() => {
                if (serialPort === port && keepReading) {
                    sendCurrencyListOverSerial();
                }
            }, 200);
        } catch (err) {
            serialPort = null;
            keepReading = false;
            setBadge(usbStatusBadge, "USB: DISCONNECTED", "badge-err");
            if (err && err.name === "NotFoundError") {
                footerStatus.textContent = "USB port selection cancelled.";
            } else {
                appendSerialLog("err", "[USB]", `Open failed: ${err ? err.message : "Unknown error"}`);
                footerStatus.textContent = `USB connection error: ${err ? err.message : "Unknown error"}`;
            }
        } finally {
            usbToggleBtn.disabled = false;
        }
    }

    async function disconnectUSB() {
        keepReading = false;
        usbToggleBtn.disabled = true;
        appendSerialLog("info", "[USB]", "Disconnecting USB port...");
        await cleanupSerialDisconnect("ESP32 USB disconnected.");
        usbToggleBtn.disabled = false;
    }

    async function cleanupSerialDisconnect(message) {
        keepReading = false;
        const portToClose = serialPort;
        serialPort = null;

        try {
            if (activeReader) {
                await activeReader.cancel().catch(() => {});
                activeReader.releaseLock();
            }
        } catch (_) {}
        activeReader = null;

        try {
            if (activePipeClosed) {
                await activePipeClosed.catch(() => {});
            }
        } catch (_) {}
        activePipeClosed = null;

        try {
            if (serialWriter) {
                await serialWriter.close().catch(() => {});
                serialWriter.releaseLock();
            }
        } catch (_) {}
        serialWriter = null;

        try {
            if (writableStreamClosed) {
                await writableStreamClosed.catch(() => {});
            }
        } catch (_) {}
        writableStreamClosed = null;

        try {
            if (portToClose) {
                await portToClose.close().catch(() => {});
            }
        } catch (_) {}

        usbToggleBtn.textContent = "Connect USB";
        usbToggleBtn.classList.remove("connected");
        setBadge(usbStatusBadge, "USB: DISCONNECTED", "badge-err");
        if (message) {
            footerStatus.textContent = message;
        }
    }

    async function readSerialLoop() {
        let lineBuffer = "";

        while (keepReading && serialPort) {
            if (!serialPort.readable) {
                await delay(50);
                continue;
            }

            const textDecoder = new TextDecoderStream();
            const pipePromise = serialPort.readable.pipeTo(textDecoder.writable).catch((pipeErr) => {
                return pipeErr;
            });
            activePipeClosed = pipePromise;
            const reader = textDecoder.readable.getReader();
            activeReader = reader;

            try {
                while (keepReading && serialPort) {
                    const { value, done } = await reader.read();
                    if (done) {
                        break;
                    }
                    if (value) {
                        lineBuffer += value;
                        let newlineIdx;
                        while ((newlineIdx = lineBuffer.indexOf("\n")) >= 0) {
                            const rawLine = lineBuffer.slice(0, newlineIdx).replace(/\r/g, "").trim();
                            lineBuffer = lineBuffer.slice(newlineIdx + 1);
                            if (rawLine.length > 0) {
                                await handleIncomingSerialLine(rawLine);
                            }
                        }
                        if (lineBuffer.length > 32768) {
                            lineBuffer = "";
                        }
                    }
                }
            } catch (err) {
                if (!keepReading) {
                    break;
                }
                // Catch and ignore non-fatal framing/break/parity/overrun errors during ESP32 boot/reboot.
                const errName = err && err.name ? err.name : "";
                const errMsg = err && err.message ? err.message : String(err);
                if (errName === "NetworkError" && !serialPort.readable) {
                    appendSerialLog("err", "[USB]", `Device lost (${errMsg}).`);
                    await cleanupSerialDisconnect("ESP32 USB device disconnected.");
                    break;
                }
                appendSerialLog("warn", "[BOOT/FRAMING]", `Ignored transient serial error (${errName || "Error"}: ${errMsg}); keeping port open.`);
                lineBuffer = "";
            } finally {
                try {
                    reader.releaseLock();
                } catch (_) {}
                if (activeReader === reader) {
                    activeReader = null;
                }
                await pipePromise.catch(() => {});
                if (activePipeClosed === pipePromise) {
                    activePipeClosed = null;
                }
            }

            if (keepReading && serialPort) {
                await delay(60);
            }
        }
    }

    function delay(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function sendSerialLine(obj) {
        if (!serialWriter || !serialPort) {
            return Promise.resolve();
        }
        const jsonLine = JSON.stringify(obj);
        const payload = jsonLine + "\n";
        serialWriteChain = serialWriteChain
            .then(async () => {
                if (serialWriter && serialPort) {
                    await serialWriter.write(payload);
                    const preview = jsonLine.length > 180
                        ? `${jsonLine.slice(0, 180)}... (${jsonLine.length} bytes)`
                        : jsonLine;
                    appendSerialLog("tx", "[TX]", preview);
                }
            })
            .catch((err) => {
                appendSerialLog("err", "[TX ERR]", err.message);
                footerStatus.textContent = `Serial write error: ${err.message}`;
            });
        return serialWriteChain;
    }

    async function sendCurrencyListOverSerial() {
        const currencies = getSortedCurrencyCodes();
        await sendSerialLine({ status: "OK", currencies });
        footerStatus.textContent = `Sent ${currencies.length} currencies to ESP32 over USB Serial.`;
    }

    async function handleIncomingSerialLine(rawLine) {
        appendSerialLog("rx", "[RX]", rawLine);

        // Plain-text command support ("GET_CURRENCIES")
        if (rawLine.toUpperCase() === "GET_CURRENCIES") {
            await sendCurrencyListOverSerial();
            return;
        }

        // Ignore ESP32 ROM bootloader / debug non-JSON text lines.
        if (!rawLine.startsWith("{")) {
            return;
        }

        let req;
        try {
            req = JSON.parse(rawLine);
        } catch (_) {
            await sendSerialLine({ status: "ERROR", error: "Malformed JSON request." });
            return;
        }

        if (!req || typeof req !== "object") {
            await sendSerialLine({ status: "ERROR", error: "Invalid JSON request." });
            return;
        }

        const cmdOrAction = String(req.action || req.cmd || "").trim().toLowerCase();

        if (
            cmdOrAction === "get_currencies" ||
            cmdOrAction === "currencies" ||
            cmdOrAction === "list_currencies" ||
            cmdOrAction === "listcurrencies"
        ) {
            await sendCurrencyListOverSerial();
            return;
        }

        if (cmdOrAction && cmdOrAction !== "exchange" && cmdOrAction !== "convert") {
            await sendSerialLine({ status: "ERROR", error: `Unsupported command/action: ${req.action || req.cmd}` });
            return;
        }

        await handleSerialExchangeRequest(req);
    }

    async function handleSerialExchangeRequest(req) {
        const fromCode = String(req.from || req.fromCurrency || "").trim().toUpperCase();
        const toCode = String(req.to || req.toCurrency || "").trim().toUpperCase();
        const rawAmount = Number(req.amount);
        const requestId = req.request_id || req.requestId
            ? String(req.request_id || req.requestId).trim()
            : null;

        if (!fromCode || !toCode) {
            await sendSerialLine({ status: "ERROR", error: "Missing source or target currency code." });
            return;
        }
        if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
            await sendSerialLine({ status: "ERROR", error: "Amount must be greater than zero." });
            return;
        }

        const fromRate = Number(currentRates[fromCode]);
        const toRate = Number(currentRates[toCode]);
        if (!Number.isFinite(fromRate) || fromRate <= 0) {
            await sendSerialLine({ status: "ERROR", error: `Unsupported currency: ${fromCode}` });
            return;
        }
        if (!Number.isFinite(toRate) || toRate <= 0) {
            await sendSerialLine({ status: "ERROR", error: `Unsupported currency: ${toCode}` });
            return;
        }

        const inputAmount = Math.round(rawAmount * 100) / 100;
        if (inputAmount <= 0) {
            await sendSerialLine({ status: "ERROR", error: "Amount must be at least 0.01." });
            return;
        }

        // Idempotency check in localSerialTransactions
        if (requestId) {
            const existing = localSerialTransactions.find((tx) => tx.request_id === requestId);
            if (existing) {
                const sameDetails =
                    existing.from_currency === fromCode &&
                    existing.to_currency === toCode &&
                    Math.abs(Number(existing.amount) - inputAmount) < 0.005;

                if (!sameDetails) {
                    await sendSerialLine({
                        status: "ERROR",
                        error: `Conflict: request_id '${requestId}' already used with different details.`
                    });
                    return;
                }

                await sendSerialLine({
                    status: "OK",
                    transaction_id: existing.txn_id,
                    converted_amount: Number(existing.converted_amount),
                    rate: Number(existing.rate)
                });
                return;
            }
        }

        const rate = Math.round((toRate / fromRate) * 1_000_000) / 1_000_000;
        const convertedAmount = Math.round(((inputAmount * toRate) / fromRate) * 100) / 100;
        const txnId = getNextTransactionId();
        const createdAt = formatIsoLocal(new Date());

        const record = {
            txn_id: txnId,
            source: "ESP32-KIOSK",
            from_currency: fromCode,
            amount: inputAmount,
            to_currency: toCode,
            converted_amount: convertedAmount,
            rate,
            created_at: createdAt,
            request_id: requestId
        };

        localSerialTransactions.unshift(record);
        saveLocalSerialTransactions();
        refreshMergedView();

        await sendSerialLine({
            status: "OK",
            transaction_id: txnId,
            converted_amount: convertedAmount,
            rate
        });

        footerStatus.textContent = `ESP32 USB conversion ${txnId}: ${inputAmount.toFixed(2)} ${fromCode} -> ${convertedAmount.toFixed(2)} ${toCode}`;

        // Completely silent/non-blocking optional sync if user connected a local Java backend.
        if (backendConnected) {
            syncTransactionToBackend(record).catch(() => {});
        }
    }

    async function syncTransactionToBackend(record) {
        try {
            await apiFetch("/api/exchange", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    fromCurrency: record.from_currency,
                    toCurrency: record.to_currency,
                    amount: record.amount,
                    requestId: record.request_id || `webusb-${record.txn_id}-${Date.now()}`
                })
            });
        } catch (_) {
            // Never disrupt Web Serial or UI if optional backend is unavailable.
        }
    }

    // ==================== Optional Local Java Backend ====================

    async function apiFetch(path, options = {}) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

        try {
            const headers = Object.assign(
                { "X-Api-Key": getApiKey() },
                options.headers || {}
            );
            const response = await fetch(`${getBaseUrl()}${path}`, {
                method: options.method || "GET",
                headers,
                body: options.body,
                signal: controller.signal
            });

            const text = await response.text();
            let payload = null;
            try {
                payload = text ? JSON.parse(text) : null;
            } catch (_) {
                payload = null;
            }

            if (!response.ok) {
                const msg = payload && payload.error ? payload.error : `HTTP ${response.status}`;
                const err = new Error(msg);
                err.status = response.status;
                throw err;
            }
            return payload;
        } finally {
            clearTimeout(timer);
        }
    }

    async function testAndPollBackend(isManualClick = false) {
        if (backendPollInFlight) {
            return;
        }
        backendPollInFlight = true;
        if (isManualClick) {
            connectBtn.disabled = true;
            setBadge(apiStatusBadge, "Backend: TESTING...", "badge-warn");
        }

        try {
            const health = await apiFetch("/api/health");
            backendConnected = true;
            const dbUp = health && String(health.status).toUpperCase() === "UP";
            setBadge(
                apiStatusBadge,
                dbUp ? "Backend: CONNECTED (MySQL UP)" : "Backend: CONNECTED (DB DOWN)",
                dbUp ? "badge-ok" : "badge-warn"
            );

            const [currData, txData] = await Promise.all([
                apiFetch("/api/currencies"),
                apiFetch("/api/transactions")
            ]);

            if (currData && currData.rates && Object.keys(currData.rates).length > 0) {
                currentRates = currData.rates;
                localStorage.setItem(STORAGE_FX_RATES_KEY, JSON.stringify(currentRates));
                setBadge(ratesStatusBadge, `FX Rates: LIVE (${Object.keys(currentRates).length})`, "badge-ok");
            }

            backendTransactions = Array.isArray(txData)
                ? txData
                : (txData && Array.isArray(txData.transactions) ? txData.transactions : []);

            refreshMergedView();
            if (isManualClick) {
                footerStatus.textContent = `Connected to optional backend (${getBaseUrl()}) — ${backendTransactions.length} MySQL transactions loaded.`;
            }
        } catch (err) {
            backendConnected = false;
            backendTransactions = [];
            if (err.status === 401 && isManualClick) {
                setBadge(apiStatusBadge, "Backend: INVALID KEY", "badge-err");
            } else if (isManualClick) {
                setBadge(apiStatusBadge, "Backend: OFFLINE", "badge-neutral");
                footerStatus.textContent = `Optional backend offline (${getBaseUrl()}). Standalone Web Serial mode remains active.`;
            } else {
                setBadge(apiStatusBadge, "Backend: STANDALONE", "badge-neutral");
            }
            refreshMergedView();
        } finally {
            backendPollInFlight = false;
            connectBtn.disabled = false;
        }
    }

    // ==================== Dashboard Rendering & Analytics ====================

    function refreshMergedView() {
        const merged = [];
        const seenRequestIds = new Set();

        for (const tx of backendTransactions) {
            merged.push(tx);
            if (tx.request_id) {
                seenRequestIds.add(tx.request_id);
            }
        }
        for (const tx of localSerialTransactions) {
            if (tx.request_id && seenRequestIds.has(tx.request_id)) {
                continue;
            }
            merged.push(tx);
        }

        merged.sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
        allTransactions = merged;

        updateCurrencyFilterOptions();
        updateKpis();
        applyFilters();
        updateCharts();
    }

    function convertToInr(fromCode, amount) {
        const amt = Number(amount);
        if (!Number.isFinite(amt) || !fromCode) {
            return 0;
        }
        const code = String(fromCode).toUpperCase();
        if (code === "INR") {
            return amt;
        }
        const fromRate = Number(currentRates[code]);
        const inrRate = Number(currentRates["INR"]);
        if (!Number.isFinite(fromRate) || fromRate <= 0 || !Number.isFinite(inrRate) || inrRate <= 0) {
            return 0;
        }
        return (amt * inrRate) / fromRate;
    }

    function updateKpis() {
        kpiTotalTxns.textContent = String(allTransactions.length);

        let totalInr = 0;
        const pairCounts = new Map();

        for (const tx of allTransactions) {
            totalInr += convertToInr(tx.from_currency, tx.amount);
            const pair = `${tx.from_currency} -> ${tx.to_currency}`;
            pairCounts.set(pair, (pairCounts.get(pair) || 0) + 1);
        }

        kpiTotalVolumeInr.textContent = `\u20B9 ${formatNumber(totalInr, 2)}`;
        kpiActiveCurrencies.textContent = String(Object.keys(currentRates).length);

        let topPair = "\u2014";
        let topCount = 0;
        for (const [pair, count] of pairCounts.entries()) {
            if (count > topCount) {
                topPair = pair;
                topCount = count;
            }
        }

        kpiTopPair.textContent = topPair;
        kpiTopPairSub.textContent = topCount > 0
            ? `${topCount} ${topCount === 1 ? "transaction" : "transactions"}`
            : "No transactions yet";
    }

    function updateCurrencyFilterOptions() {
        const previous = currencyFilter.value || "ALL";
        const seen = new Set();
        for (const tx of allTransactions) {
            if (tx.from_currency) seen.add(tx.from_currency);
            if (tx.to_currency) seen.add(tx.to_currency);
        }
        const sorted = Array.from(seen).sort();

        currencyFilter.innerHTML = "";
        const allOpt = document.createElement("option");
        allOpt.value = "ALL";
        allOpt.textContent = "All Currencies";
        currencyFilter.appendChild(allOpt);

        for (const code of sorted) {
            const opt = document.createElement("option");
            opt.value = code;
            opt.textContent = code;
            currencyFilter.appendChild(opt);
        }

        currencyFilter.value = seen.has(previous) ? previous : "ALL";
    }

    function applyFilters() {
        const search = (searchInput.value || "").trim().toUpperCase();
        const selectedCurrency = currencyFilter.value || "ALL";

        filteredTransactions = allTransactions.filter((tx) => {
            if (selectedCurrency !== "ALL") {
                const matchCurrency =
                    String(tx.from_currency || "").toUpperCase() === selectedCurrency ||
                    String(tx.to_currency || "").toUpperCase() === selectedCurrency;
                if (!matchCurrency) {
                    return false;
                }
            }
            if (!search) {
                return true;
            }
            const haystack = [
                tx.txn_id,
                tx.transaction_id,
                tx.source,
                tx.from_currency,
                tx.to_currency,
                tx.receipt_number
            ].map((v) => String(v || "").toUpperCase()).join(" ");
            return haystack.includes(search);
        });

        renderTable();
    }

    function renderTable() {
        transactionsBody.innerHTML = "";
        if (filteredTransactions.length === 0) {
            const tr = document.createElement("tr");
            const td = document.createElement("td");
            td.colSpan = 8;
            td.className = "empty-cell";
            td.textContent = allTransactions.length === 0
                ? "No transactions recorded yet. Click 'Connect USB' to link your ESP32."
                : "No transactions match the current filter.";
            tr.appendChild(td);
            transactionsBody.appendChild(tr);
            return;
        }

        for (const tx of filteredTransactions) {
            const tr = document.createElement("tr");

            const tdId = document.createElement("td");
            tdId.textContent = tx.txn_id || `TXN${tx.transaction_id}`;
            tr.appendChild(tdId);

            const tdSource = document.createElement("td");
            const pill = document.createElement("span");
            const srcText = tx.source || "ESP32-KIOSK";
            pill.textContent = srcText;
            pill.className = `source-pill ${srcText === "ESP32-KIOSK" ? "source-kiosk" : "source-api"}`;
            tdSource.appendChild(pill);
            tr.appendChild(tdSource);

            const tdFrom = document.createElement("td");
            tdFrom.textContent = tx.from_currency || "";
            tr.appendChild(tdFrom);

            const tdAmount = document.createElement("td");
            tdAmount.textContent = formatNumber(tx.amount, 2);
            tr.appendChild(tdAmount);

            const tdTo = document.createElement("td");
            tdTo.textContent = tx.to_currency || "";
            tr.appendChild(tdTo);

            const tdConverted = document.createElement("td");
            tdConverted.textContent = formatNumber(tx.converted_amount, 2);
            tr.appendChild(tdConverted);

            const tdRate = document.createElement("td");
            tdRate.textContent = formatRate(tx.rate);
            tr.appendChild(tdRate);

            const tdTs = document.createElement("td");
            tdTs.textContent = formatTimestamp(tx.created_at);
            tr.appendChild(tdTs);

            transactionsBody.appendChild(tr);
        }
    }

    function updateCharts() {
        if (typeof window.Chart === "undefined") {
            return;
        }

        const toCounts = new Map();
        const pairCounts = new Map();
        for (const tx of allTransactions) {
            if (tx.to_currency) {
                toCounts.set(tx.to_currency, (toCounts.get(tx.to_currency) || 0) + 1);
            }
            const pair = `${tx.from_currency} -> ${tx.to_currency}`;
            pairCounts.set(pair, (pairCounts.get(pair) || 0) + 1);
        }

        const topTo = Array.from(toCounts.entries())
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, 10);

        const barLabels = topTo.map((x) => x[0]);
        const barValues = topTo.map((x) => x[1]);

        if (!targetBarChart) {
            const barCtx = document.getElementById("targetCurrencyChart").getContext("2d");
            targetBarChart = new Chart(barCtx, {
                type: "bar",
                data: {
                    labels: barLabels,
                    datasets: [{
                        label: "Transactions",
                        data: barValues,
                        backgroundColor: "#38bdf8",
                        borderRadius: 6
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    animation: false,
                    plugins: { legend: { display: false } },
                    scales: {
                        x: { ticks: { color: "#cbd5e1" }, grid: { color: "#1e293b" } },
                        y: { beginAtZero: true, ticks: { precision: 0, color: "#cbd5e1" }, grid: { color: "#1e293b" } }
                    }
                }
            });
        } else {
            targetBarChart.data.labels = barLabels;
            targetBarChart.data.datasets[0].data = barValues;
            targetBarChart.update("none");
        }

        const sortedPairs = Array.from(pairCounts.entries())
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
        const pieLabels = [];
        const pieValues = [];
        let otherTotal = 0;

        sortedPairs.forEach(([pair, count], idx) => {
            if (idx < 7) {
                pieLabels.push(pair);
                pieValues.push(count);
            } else {
                otherTotal += count;
            }
        });
        if (otherTotal > 0) {
            pieLabels.push("Other");
            pieValues.push(otherTotal);
        }

        const palette = ["#38bdf8", "#10b981", "#a78bfa", "#f59e0b", "#f43f5e", "#22d3ee", "#fb7185", "#64748b"];
        if (!pairPieChart) {
            const pieCtx = document.getElementById("pairShareChart").getContext("2d");
            pairPieChart = new Chart(pieCtx, {
                type: "doughnut",
                data: {
                    labels: pieLabels,
                    datasets: [{
                        data: pieValues,
                        backgroundColor: palette,
                        borderColor: "#0f172a",
                        borderWidth: 2
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    animation: false,
                    plugins: {
                        legend: {
                            position: "right",
                            labels: { color: "#e2e8f0", boxWidth: 12 }
                        }
                    }
                }
            });
        } else {
            pairPieChart.data.labels = pieLabels;
            pairPieChart.data.datasets[0].data = pieValues;
            pairPieChart.update("none");
        }
    }

    function exportCsv() {
        const headers = ["Txn ID", "Source", "From", "Input Amount", "To", "Converted Amount", "Rate", "Timestamp", "Request ID"];
        const lines = [headers.join(",")];

        for (const tx of filteredTransactions) {
            const row = [
                tx.txn_id || `TXN${tx.transaction_id}`,
                tx.source || "",
                tx.from_currency || "",
                tx.amount != null ? String(tx.amount) : "",
                tx.to_currency || "",
                tx.converted_amount != null ? String(tx.converted_amount) : "",
                tx.rate != null ? String(tx.rate) : "",
                formatTimestamp(tx.created_at),
                tx.request_id || ""
            ].map(csvEscape);
            lines.push(row.join(","));
        }

        const blob = new Blob([lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        const now = new Date();
        const pad = (n) => String(n).padStart(2, "0");
        const fileTs = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
        link.href = url;
        link.download = `kiosk_transactions_${fileTs}.csv`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
    }

    function clearLocalHistory() {
        if (localSerialTransactions.length === 0) {
            footerStatus.textContent = "Local Web Serial transaction history is already empty.";
            return;
        }
        localSerialTransactions = [];
        saveLocalSerialTransactions();
        refreshMergedView();
        appendSerialLog("info", "[INFO]", "Cleared local Web Serial transaction history.");
        footerStatus.textContent = "Cleared local Web Serial transaction history from browser storage.";
    }

    function csvEscape(val) {
        const str = String(val == null ? "" : val);
        if (/[",\r\n]/.test(str)) {
            return `"${str.replace(/"/g, "\"\"")}"`;
        }
        return str;
    }

    function formatNumber(val, decimals) {
        const num = Number(val);
        if (!Number.isFinite(num)) {
            return (0).toFixed(decimals);
        }
        return num.toLocaleString("en-US", {
            minimumFractionDigits: decimals,
            maximumFractionDigits: decimals
        });
    }

    function formatRate(val) {
        const num = Number(val);
        if (!Number.isFinite(num)) {
            return "0.00";
        }
        return num.toLocaleString("en-US", {
            minimumFractionDigits: 2,
            maximumFractionDigits: 6
        });
    }

    function formatIsoLocal(date) {
        const pad = (n) => String(n).padStart(2, "0");
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    }

    function formatTimestamp(iso) {
        if (!iso) {
            return "N/A";
        }
        return String(iso).replace("T", " ").slice(0, 19);
    }

    // ==================== Init & Event Listeners ====================

    loadPersistedState();
    checkWebSerialSupport();
    refreshMergedView();

    usbToggleBtn.addEventListener("click", toggleUsbConnection);
    syncRatesBtn.addEventListener("click", fetchLiveFxRates);

    connectBtn.addEventListener("click", () => {
        tunnelUrlInput.value = getBaseUrl();
        saveConnectionSettings();
        testAndPollBackend(true);
    });

    tunnelUrlInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
            tunnelUrlInput.value = getBaseUrl();
            saveConnectionSettings();
            testAndPollBackend(true);
        }
    });

    apiKeyInput.addEventListener("change", saveConnectionSettings);
    searchInput.addEventListener("input", applyFilters);
    currencyFilter.addEventListener("change", applyFilters);
    exportCsvBtn.addEventListener("click", exportCsv);
    clearHistoryBtn.addEventListener("click", clearLocalHistory);

    if (toggleMonitorBtn && serialMonitorBody) {
        toggleMonitorBtn.addEventListener("click", () => {
            const collapsed = serialMonitorBody.classList.toggle("collapsed");
            toggleMonitorBtn.setAttribute("aria-expanded", String(!collapsed));
            if (monitorChevron) {
                monitorChevron.textContent = collapsed ? "\u25B6" : "\u25BC";
            }
        });
    }

    if (clearMonitorBtn && serialLogOutput) {
        clearMonitorBtn.addEventListener("click", () => {
            serialLogOutput.innerHTML = "";
            logCount = 0;
            if (monitorCountBadge) {
                monitorCountBadge.textContent = "0";
            }
        });
    }

    fetchLiveFxRates();

    // Only auto-poll optional backend if user previously saved a custom tunnel URL;
    // otherwise remain silently in standalone mode until Connect / Test is clicked.
    const savedUrl = localStorage.getItem(STORAGE_URL_KEY);
    if (savedUrl && savedUrl !== DEFAULT_TUNNEL_URL) {
        testAndPollBackend(false);
    }

    setInterval(() => {
        if (backendConnected) {
            testAndPollBackend(false);
        }
    }, POLL_INTERVAL_MS);
})();
