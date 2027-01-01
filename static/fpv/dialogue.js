import {LocalWhisper} from "./whisper.mjs";
const POST_SPEECH_LISTEN_DELAY_MS = 300;
const RETRY_LISTEN_DELAY_MS = 350;
const FAST_EMPTY_THRESHOLD_MS = 1000;
const MAX_CONSECUTIVE_EMPTY_MIC = 3;

/** Manage turn-taking between speech synthesis and Web Speech recognition. */
// Alternate listening and playback so the speaker cannot approve its own plan.
export function dialogue(button, respond, note, options = {}) {
  const local=["127.0.0.1","localhost"].includes(window.location?.hostname);
  const NativeRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  const Recognition = local ? LocalWhisper : NativeRec;
  const synth = window.speechSynthesis;
  const allowBargeIn = Boolean(options?.bargeIn);

  let active = false;
  let turn = 0;
  let mic = null;
  let bargeMic = null;
  let timer = null;
  let utterance = null;
  let emptyCount = 0;

  /** Update button text and aria-pressed state to match active dialogue mode. */
  function setLabel(text) {
    button.textContent = text;
    button.setAttribute("aria-pressed", String(active));
  }

  /** Cancel pending recognition, speech synthesis, and turn timers. */
  function interrupt() {
    turn++;
    clearTimeout(timer);
    mic?.abort();
    mic = null;
    bargeMic?.abort();
    bargeMic = null;
    if (utterance) synth.cancel();
    utterance = null;
  }

  /** Forward a recognized or barged-in transcript to the responder and speak its reply. */
  async function submitTranscript(transcript) {
    const currentTurn = turn;
    setLabel("Thinking · Off");
    try {
      const answer = await respond(transcript);
      if (currentTurn === turn) say(answer);
    } catch {
      if (currentTurn === turn) close("Could not process voice · Hands-free off");
    }
  }

  /** Interrupt active TTS playback immediately and handle optional spoken override text. */
  async function bargeIn(transcript = "") {
    if (!active) return;
    interrupt();
    emptyCount = 0;
    const clean = typeof transcript === "string" ? transcript.trim() : "";
    if (!clean) {
      timer = setTimeout(listen, RETRY_LISTEN_DELAY_MS);
      return;
    }
    await submitTranscript(clean);
  }

  /** Start a passive native speech watcher during TTS when duplex barge-in is enabled. */
  function startBargeWatcher(currentTurn) {
    if (!allowBargeIn || !Recognition) return;
    try {
      bargeMic = new Recognition();
      const watcher = bargeMic;
      if (local) {
        // Keep recording the interruption while cancelling only playback.
        watcher.onvoice = () => {
          if (bargeMic !== watcher || !utterance || currentTurn !== turn) return;
          utterance.onend = utterance.onerror = null;
          utterance = null;
          synth.cancel();
          setLabel("Listening · Off");
        };
        watcher.onend = () => {
          if (watcher === bargeMic && !utterance) bargeIn();
        };
      }
      bargeMic.lang = "en-US";
      bargeMic.continuous = true;
      bargeMic.interimResults = true;
      bargeMic.onresult = (event) => {
        if (!active || currentTurn !== turn || watcher !== bargeMic) return;
        const results = Array.from(event.results || []);
        const text = results.map((item) => item[0]?.transcript || "").join(" ").trim();
        if (!text) return;
        const isFinal = results.some((item) => item.isFinal);
        if (isFinal) {
          // Overlapping speaker audio must never approve or launch a plan.
          const stop = /^(?:please )?(?:cancel|stop|abort|halt|never mind|stop listening)[.!?]*$/i;
          bargeIn(local && !stop.test(text) ? "" : text);
        } else if (utterance) {
          synth.cancel();
          utterance = null;
        }
      };
      bargeMic.onerror = () => watcher.onend?.();
      bargeMic.start();
    } catch {
      bargeMic = null;
    }
  }

  /** Disable hands-free voice dialogue and display an optional status note. */
  function close(message) {
    active = false;
    interrupt();
    setLabel("Hands-free");
    if (message) note(message);
  }

  /** Speak one system reply aloud and transition back to listening on completion. */
  function say(message) {
    if (!active) return;
    if (!message) {
      timer = setTimeout(listen, POST_SPEECH_LISTEN_DELAY_MS);
      return;
    }

    interrupt();
    const currentTurn = turn;
    setLabel("Speaking · Off");

    utterance = new SpeechSynthesisUtterance(message);
    utterance.lang = "en-US";
    if(local){
      const voice=synth.getVoices?.().find(v=>v.localService && /^en[-_]/i.test(v.lang));
      if(voice) utterance.voice=voice;
    }
    utterance.onend = () => {
      if (currentTurn !== turn) return;
      bargeMic?.abort();
      bargeMic = null;
      utterance = null;
      timer = setTimeout(listen, POST_SPEECH_LISTEN_DELAY_MS);
    };
    utterance.onerror = () => {
      if (currentTurn === turn) {
        close("Speech playback failed · Hands-free off");
      }
    };
    synth.speak(utterance);
    startBargeWatcher(currentTurn);
  }

  /** Open a single speech-recognition turn and dispatch final transcript to respond(). */
  function listen() {
    if (!active) return;

    const currentTurn = ++turn;
    mic = new Recognition();
    mic.onprocessing=()=>{if(currentTurn===turn)setLabel("Whisper · Off");};
    mic.lang = "en-US";
    mic.continuous = false;

    let transcript = "";
    const startedAt = Date.now();
    setLabel("Listening · Off");

    mic.onresult = (event) => {
      if (currentTurn !== turn) return;
      transcript = Array.from(event.results)
        .filter((item) => item.isFinal)
        .map((item) => item[0].transcript)
        .join(" ")
        .trim();
    };

    mic.onerror = (event) => {
      if (currentTurn !== turn || event.error === "no-speech") return;
      close(
        `Hands-free off · ${event.error} · Check microphone access and the local dashboard`,
      );
    };

    mic.onend = async () => {
      if (currentTurn !== turn) return;
      mic = null;

      if (!transcript) {
        emptyCount = Date.now() - startedAt < FAST_EMPTY_THRESHOLD_MS ? emptyCount + 1 : 0;
        if (emptyCount >= MAX_CONSECUTIVE_EMPTY_MIC) {
          close("Microphone unavailable · Hands-free off");
          return;
        }
        timer = setTimeout(listen, RETRY_LISTEN_DELAY_MS);
        return;
      }

      emptyCount = 0;
      await submitTranscript(transcript);
    };

    try {
      mic.start();
    } catch {
      close("Could not open microphone · Hands-free off");
    }
  }

  /** Start hands-free dialogue if the browser supports Web Speech APIs. */
  function open(greeting) {
    if (!Recognition || !synth || !window.SpeechSynthesisUtterance) {
      note(
        "Hands-free needs speech recognition and playback · Try Chrome on localhost",
      );
      return;
    }

    active = true;
    emptyCount = 0;
    say(greeting);
  }

  close();
  return {
    open,
    close,
    say,
    bargeIn,
    get active() {
      return active;
    },
    get speaking() {
      return Boolean(active && utterance);
    },
  };
}
