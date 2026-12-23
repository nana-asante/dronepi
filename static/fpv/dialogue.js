const POST_SPEECH_LISTEN_DELAY_MS = 300;
const RETRY_LISTEN_DELAY_MS = 350;
const FAST_EMPTY_THRESHOLD_MS = 1000;
const MAX_CONSECUTIVE_EMPTY_MIC = 3;

/** Manage turn-taking between speech synthesis and Web Speech recognition. */
// Alternate listening and playback so the speaker cannot approve its own plan.
export function dialogue(button, respond, note) {
  const Recognition =
    window.SpeechRecognition || window.webkitSpeechRecognition;
  const synth = window.speechSynthesis;

  let active = false;
  let turn = 0;
  let mic = null;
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
    if (utterance) synth.cancel();
    utterance = null;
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

    interrupt();
    const currentTurn = turn;
    setLabel("Speaking · Off");

    utterance = new SpeechSynthesisUtterance(message);
    utterance.lang = "en-US";
    utterance.onend = () => {
      if (currentTurn !== turn) return;
      utterance = null;
      timer = setTimeout(listen, POST_SPEECH_LISTEN_DELAY_MS);
    };
    utterance.onerror = () => {
      if (currentTurn === turn) {
        close("Speech playback failed · Hands-free off");
      }
    };
    synth.speak(utterance);
  }

  /** Open a single speech-recognition turn and dispatch final transcript to respond(). */
  function listen() {
    if (!active) return;

    const currentTurn = ++turn;
    mic = new Recognition();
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
        `Hands-free off · ${event.error} · Check Chrome microphone access and connection`,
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
      setLabel("Thinking · Off");
      try {
        const answer = await respond(transcript);
        if (currentTurn === turn) say(answer);
      } catch {
        if (currentTurn === turn) close("Could not process voice · Hands-free off");
      }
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
    get active() {
      return active;
    },
  };
}
