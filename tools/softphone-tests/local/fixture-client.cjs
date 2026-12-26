// Browser client for the local fixture app (version 1 only: ring, answer,
// decline, talk both ways, hang up, wrap-up, outgoing). Speaks the contract
// WebSocket format to the stand-in relay. Served by local/fake-app.cjs.
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const TAB = (() => {
    let t = sessionStorage.getItem("sp_tab");
    if (!t) {
      t = "tab_" + Math.random().toString(36).slice(2) + Date.now().toString(36);
      sessionStorage.setItem("sp_tab", t);
    }
    return t;
  })();

  let me = null;
  let state = null;
  let pollTimer = null;
  let presenceTimer = null;
  let pollBusy = false;
  let micReady = false;
  let micState = "prompt";
  let micError = "";
  let micCtx = null;
  let micNode = null;
  let playerCtx = null;
  let playerNode = null;
  let conn = null; // {callId, ws, seq, open, closed, closeCode}
  let tabActive = true;
  let otherTab = false;
  let wrapShownFor = null;
  let enabled = false;

  // ---- G.711 mu-law -----------------------------------------------------
  function ulawFromFloat(float) {
    const out = new Uint8Array(float.length);
    for (let i = 0; i < float.length; i++) {
      let s = Math.round(Math.max(-1, Math.min(1, float[i])) * 32767);
      const sign = s < 0 ? 0x80 : 0;
      let mag = s < 0 ? -s : s;
      if (mag > 32635) mag = 32635;
      mag += 0x84;
      let exponent = 7;
      for (let mask = 0x4000; (mag & mask) === 0 && exponent > 0; exponent--, mask >>= 1) {}
      const mantissa = (mag >> (exponent + 3)) & 0x0f;
      out[i] = (~(sign | (exponent << 4) | mantissa)) & 0xff;
    }
    return out;
  }
  const DECODE = new Int16Array(256);
  for (let u = 0; u < 256; u++) {
    const inv = ~u & 0xff;
    const sign = inv & 0x80;
    const exponent = (inv >> 4) & 0x07;
    const mantissa = inv & 0x0f;
    let sample = ((mantissa << 3) + 0x84) << exponent;
    sample -= 0x84;
    DECODE[u] = sign ? -sample : sample;
  }
  function ulawToFloat(bytes) {
    const out = new Float32Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) out[i] = DECODE[bytes[i] & 0xff] / 32768;
    return out;
  }

  async function post(url, body) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body || {}),
      cache: "no-store",
    });
    let json = null;
    try {
      json = await res.json();
    } catch {}
    return { status: res.status, ok: res.ok, json: json || {} };
  }

  // ---- Presence ---------------------------------------------------------
  async function sendPresence(takeover = false) {
    if (!me) return;
    try {
      const res = await post("/api/softphone/presence", {
        tab: TAB,
        ready: micReady && micState === "granted",
        mic: micState,
        takeover,
      });
      const wasActive = tabActive;
      if (res.ok && res.json?.active === true) {
        tabActive = true;
        otherTab = false;
      } else if (res.ok && res.json?.reason === "other_tab") {
        tabActive = false;
        otherTab = true;
      }
      if (wasActive !== tabActive) render();
    } catch {}
  }

  // ---- Audio ------------------------------------------------------------
  async function enableMic() {
    micError = "";
    micState = "prompt";
    try {
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
        const e = new Error("no media devices");
        e.name = "NotSupportedError";
        throw e;
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      });
      if (!micCtx) {
        micCtx = new AudioContext({ sampleRate: 48000 });
        await micCtx.audioWorklet.addModule("/mic-worklet.cjs");
        const src = micCtx.createMediaStreamSource(stream);
        micNode = new AudioWorkletNode(micCtx, "mic-processor", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
        const sink = micCtx.createGain();
        sink.gain.value = 0;
        src.connect(micNode);
        micNode.connect(sink);
        sink.connect(micCtx.destination);
        micNode.port.onmessage = (ev) => sendMicFrame(ev.data);
      }
      if (micCtx.state === "suspended") await micCtx.resume();
      if (!playerCtx) {
        playerCtx = new AudioContext({ sampleRate: 48000 });
        await playerCtx.audioWorklet.addModule("/player-worklet.cjs");
        playerNode = new AudioWorkletNode(playerCtx, "player-processor", {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
        playerNode.connect(playerCtx.destination);
      }
      if (playerCtx.state === "suspended") await playerCtx.resume();
      micReady = true;
      micState = "granted";
    } catch (err) {
      micReady = false;
      if (err && err.name === "NotAllowedError") {
        micState = "denied";
        micError = "Microphone is blocked. Allow microphone access in your browser, then try again.";
      } else {
        micState = "error";
        micError = "Microphone could not start. Check your headset, then try again.";
      }
    }
    await sendPresence(false);
    render();
  }

  function sendMicFrame(samples) {
    if (!conn || !conn.ws || conn.ws.readyState !== 1) return;
    const ulaw = ulawFromFloat(samples);
    const buf = new ArrayBuffer(8 + 160);
    const dv = new DataView(buf);
    const u8 = new Uint8Array(buf);
    u8[0] = 1;
    u8[1] = 0;
    dv.setUint16(2, conn.seq & 0xffff, false);
    dv.setUint32(4, Date.now() >>> 0, false);
    conn.seq = (conn.seq + 1) & 0xffff;
    u8.set(ulaw.subarray(0, 160), 8);
    try {
      conn.ws.send(buf);
    } catch {}
  }

  function resetPlayer() {
    try {
      playerNode?.port.postMessage({ type: "reset" });
    } catch {}
  }

  function closeConn(code = 1000) {
    if (conn && conn.ws) {
      try {
        conn.ws.close(code);
      } catch {}
    }
    conn = null;
    resetPlayer();
  }

  async function connectRoom(callId) {
    if (conn && conn.callId === callId && conn.ws && (conn.ws.readyState === 0 || conn.ws.readyState === 1)) return;
    if (conn && conn.connecting) return;
    closeConn(1000);
    conn = { callId, ws: null, seq: 0, open: false, closed: false, closeCode: null, connecting: true };
    const res = await post("/api/softphone/token", { callId, tab: TAB });
    if (!res.ok || !res.json?.url || !res.json?.token) {
      if (conn && conn.callId === callId && conn.connecting) conn = null;
      return;
    }
    if (res.json.room && res.json.room !== callId) {
      // Room id is the call id per contract; accept the app's room value.
    }
    let ws;
    try {
      ws = new WebSocket(res.json.url, ["ccv1", res.json.token]);
    } catch {
      conn = null;
      return;
    }
    ws.binaryType = "arraybuffer";
    const myConn = conn;
    myConn.ws = ws;
    myConn.connecting = false;
    ws.onopen = () => {
      if (conn === myConn) myConn.open = true;
    };
    ws.onmessage = (ev) => {
      if (conn !== myConn) return;
      if (typeof ev.data === "string") {
        let msg = null;
        try {
          msg = JSON.parse(ev.data);
        } catch {}
        if (msg && msg.t === "bye") {
          // If the call ended, poll shows wrap-up; if taken over, close code 4001 follows.
          if (msg.reason === "taken_over") {
            otherTab = true;
            tabActive = false;
          }
        }
        return;
      }
      if (ev.data instanceof ArrayBuffer && ev.data.byteLength >= 168) {
        const u8 = new Uint8Array(ev.data);
        if (u8[0] !== 1) return;
        const samples = ulawToFloat(u8.subarray(8, 168));
        try {
          playerNode?.port.postMessage({ type: "audio", samples }, [samples.buffer]);
        } catch {}
      }
    };
    ws.onclose = (ev) => {
      if (conn !== myConn) return;
      myConn.closed = true;
      myConn.closeCode = ev.code;
      if (ev.code === 4001) {
        otherTab = true;
        tabActive = false;
        resetPlayer();
        render();
      } else if (ev.code === 4000) {
        // Call ended; poll will clear the call and show wrap-up.
      } else if (ev.code === 4003) {
        render();
      } else {
        // Unexpected close: allow the next poll to reconnect if a call is still ours.
        conn = null;
      }
    };
    ws.onerror = () => {};
  }

  // ---- State polling and rendering --------------------------------------
  function calls() {
    return (state && state.snapshot && state.snapshot.calls) || [];
  }
  const isOpen = (c) => !["ended", "transferred"].includes(c.state);
  function offeredCall() {
    return calls().find((c) => c.state === "queued" && c.offered_agent_id === me?.agentId);
  }
  function activeCall() {
    return calls().find((c) => isOpen(c) && c.agent_id === me?.agentId);
  }
  function wrapCall() {
    return calls().find(
      (c) => c.agent_id === me?.agentId && !c.disposition && c.state === "ended" && Boolean(c.connected_at),
    );
  }

  function callerLabel(c) {
    if (!c) return "";
    const name = c.caller_label || c.caller_name || "Caller";
    return c.caller_number ? `${name} · ${c.caller_number}` : name;
  }

  async function pollNow() {
    if (pollBusy) return;
    pollBusy = true;
    try {
      const res = await fetch("/api/state?light=1", { cache: "no-store" });
      if (res.ok) {
        state = await res.json();
        if (state.viewer) me = state.viewer;
        render();
        syncConnection();
      }
    } catch {
    } finally {
      pollBusy = false;
    }
  }

  function desired() {
    const active = activeCall();
    if (active) return active;
    const offered = offeredCall();
    if (offered) return offered;
    return null;
  }

  function syncConnection() {
    if (!me) return;
    const want = desired();
    if (want && tabActive && micReady) {
      if (!conn || conn.callId !== want.id) connectRoom(want.id);
    } else if (conn && (!want || !tabActive || !micReady)) {
      if (!conn.connecting) closeConn(1000);
    }
  }

  function setHidden(el, hidden) {
    if (!el) return;
    if (hidden) el.setAttribute("hidden", "");
    else el.removeAttribute("hidden");
  }

  function render() {
    if (!me || !state) return;
    const agent = (state.snapshot?.agents || []).find((a) => a.id === me.agentId);
    $("who-name").textContent = me.name || "Signed in";
    const avail = $("availability");
    if (agent && avail.value !== agent.status) avail.value = agent.status;
    $("mic-status").textContent = micReady ? "Microphone ready" : micError || "Turn on your microphone to take calls.";
    $("mic-status").setAttribute("role", micError ? "alert" : "status");
    $("mic-status").classList.toggle("error", Boolean(micError));
    setHidden($("mic-btn"), micReady);
    $("mic-btn").textContent = micError ? "Try microphone again" : "Turn on microphone";

    setHidden($("other-tab"), !otherTab);

    const offered = offeredCall();
    const active = activeCall();
    const wrap = active ? null : wrapCall();

    setHidden($("offer-box"), !offered || otherTab || Boolean(active));
    if (offered) {
      $("offer-caller").textContent = callerLabel(offered);
      $("offer-queue").textContent = offered.queue_name || "Incoming call";
    }

    setHidden($("call-box"), !active || otherTab);
    if (active) {
      $("call-caller").textContent = callerLabel(active);
      let label = "Connecting…";
      if (active.state === "bridged") label = "Connected";
      else if (active.state === "dialing" || active.state === "initiating") label = "Calling…";
      $("call-state-text").textContent = label;
    }

    setHidden($("wrap-box"), !wrap || otherTab);
    if (wrap) {
      $("wrap-caller").textContent = callerLabel(wrap);
      if (wrapShownFor !== wrap.id) {
        wrapShownFor = wrap.id;
        $("wrap-notes").value = "";
        for (const r of document.querySelectorAll('input[name="outcome"]')) r.checked = false;
      }
      const picked = document.querySelector('input[name="outcome"]:checked');
      $("finish-wrap-btn").disabled = !picked;
    } else if (!wrap) {
      wrapShownFor = null;
    }

    setHidden($("dialer-box"), Boolean(active) || Boolean(wrap) || otherTab);
  }

  async function act(fn) {
    try {
      const res = await fn();
      if (res && res.ok === false) {
        const msg = res.json?.error || "Something went wrong. Try again.";
        $("notice").textContent = typeof msg === "string" ? msg : "Something went wrong. Try again.";
      } else {
        $("notice").textContent = "";
      }
    } catch (e) {
      $("notice").textContent = "Could not reach the server. Try again.";
    }
    await pollNow();
  }

  let loginBound = false;
  function bindLogin() {
    if (loginBound) return;
    loginBound = true;
    $("login-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      $("login-error").textContent = "";
      const username = $("login-username").value.trim();
      const password = $("login-password").value;
      const res = await post("/api/auth/login", { username, password });
      if (!res.ok) {
        $("login-error").textContent = "Wrong username or password.";
        return;
      }
      me = res.json.viewer;
      await showApp();
    });
  }

  function bind() {
    $("availability").addEventListener("change", (e) => {
      const status = e.target.value;
      act(() => post("/api/agent", { agentId: me.agentId, status }));
    });

    $("mic-btn").addEventListener("click", () => enableMic());
    $("takeover-btn").addEventListener("click", async () => {
      await sendPresence(true);
      render();
      syncConnection();
    });

    $("answer-btn").addEventListener("click", () => {
      const c = offeredCall();
      if (!c) return;
      act(() => post("/api/calls", { action: "answer", callId: c.id, agentId: me.agentId }));
    });
    $("decline-btn").addEventListener("click", () => {
      const c = offeredCall();
      if (!c) return;
      act(() => post("/api/calls", { action: "decline", callId: c.id, agentId: me.agentId }));
    });
    $("hangup-btn").addEventListener("click", () => {
      const c = activeCall();
      if (!c) return;
      act(() => post("/api/calls/" + encodeURIComponent(c.id), { action: "hangup" }));
    });
    for (const r of document.querySelectorAll('input[name="outcome"]')) {
      r.addEventListener("change", render);
    }
    $("finish-wrap-btn").addEventListener("click", () => {
      const c = wrapCall();
      const picked = document.querySelector('input[name="outcome"]:checked');
      if (!c || !picked) return;
      act(() =>
        post("/api/calls/" + encodeURIComponent(c.id), {
          action: "dispose",
          disposition: picked.value,
          notes: $("wrap-notes").value || "",
        }),
      );
    });

    $("dial-form").addEventListener("submit", (e) => {
      e.preventDefault();
      $("dialer-error").textContent = "";
      const destination = $("dial-input").value.trim();
      if (!/^\+1\d{10}$/.test(destination)) {
        $("dialer-error").textContent = "Enter a phone number with country code.";
        return;
      }
      act(() =>
        post("/api/calls", { action: "outbound", agentId: me.agentId, destination }).then((res) => {
          if (!res.ok) $("dialer-error").textContent = res.json?.error || "Could not start the call.";
          return res;
        }),
      );
    });
    $("dialpad-btn").addEventListener("click", () => {
      const pad = $("dialpad");
      const showing = !pad.hasAttribute("hidden");
      setHidden(pad, showing);
      $("dialpad-btn").setAttribute("aria-expanded", showing ? "false" : "true");
      updateCallButton();
    });
    for (const b of document.querySelectorAll("#dialpad button[data-key]")) {
      b.addEventListener("click", () => {
        $("dial-input").value += b.getAttribute("data-key");
        updateCallButton();
      });
    }
    $("dial-input").addEventListener("input", updateCallButton);
  }

  function formatPhone(v) {
    const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(v);
    return m ? `+1 (${m[1]}) ${m[2]}-${m[3]}` : v;
  }
  function updateCallButton() {
    const v = $("dial-input").value.trim();
    $("call-btn").textContent = /^\+1\d{10}$/.test(v) ? "Call " + formatPhone(v) : "Call";
  }

  async function showApp() {
    setHidden($("login-view"), true);
    setHidden($("app-view"), false);
    if (!enabled) {
      enabled = true;
      bind();
    }
    updateCallButton();
    await pollNow();
    await sendPresence(false);
    render();
    syncConnection();
    clearInterval(pollTimer);
    pollTimer = setInterval(pollNow, 300);
    clearInterval(presenceTimer);
    presenceTimer = setInterval(() => sendPresence(false), 20000);
  }

  async function boot() {
    bindLogin();
    try {
      const res = await fetch("/api/auth/session", { cache: "no-store" });
      if (res.ok) {
        const j = await res.json();
        if (j && j.viewer) {
          me = j.viewer;
          await showApp();
          return;
        }
      }
    } catch {}
    setHidden($("app-view"), true);
    setHidden($("login-view"), false);
  }
  boot();
})();
