let recordButtonEnabled = false;

function enableRecordButtonOnce() {
  if (!recordButtonEnabled) {
    const recordButton = document.getElementById("recordDownloadBtn");
    recordButton.disabled = false;
    recordButton.title = "Download je beat";
    recordButtonEnabled = true;
  }
}

// ---- Samples & instrumenten ----
// Eén centrale lijst met alle samples. Ze worden één keer geladen en daarna gedeeld door
// de live sequencer en de WAV-export (die elk hun eigen set instrumenten bouwen).
const SAMPLE_BASE_URL = "/beat_sequencer/samples/";
const PIANO_BASE_URL = "https://tonejs.github.io/audio/salamander/";

const SAMPLE_URLS = {
  kick: { C1: SAMPLE_BASE_URL + "kick.wav" },
  snare: { C1: SAMPLE_BASE_URL + "snare.wav" },
  openhihat: { C1: SAMPLE_BASE_URL + "open_hi_hat.wav" },
  hihat: { C1: SAMPLE_BASE_URL + "closed_hi_hat.wav" },
  cymbal: { C1: SAMPLE_BASE_URL + "cymbal.wav" },
  tom: { C1: SAMPLE_BASE_URL + "tom.wav" },
  bass: {
    G2: SAMPLE_BASE_URL + "bass_G2.wav",
    D3: SAMPLE_BASE_URL + "bass_D3.wav",
    C3: SAMPLE_BASE_URL + "bass_C3.wav",
    A2: SAMPLE_BASE_URL + "bass_A2.wav",
    E2: SAMPLE_BASE_URL + "bass_E2.wav",
  },
  piano: {
    C4: PIANO_BASE_URL + "C4.mp3",
    "D#4": PIANO_BASE_URL + "Ds4.mp3",
    "F#4": PIANO_BASE_URL + "Fs4.mp3",
    A4: PIANO_BASE_URL + "A4.mp3",
    C5: PIANO_BASE_URL + "C5.mp3",
  },
};

let sampleBuffersPromise = null;

// Laadt alle samples één keer; volgende aanroepen krijgen dezelfde promise terug.
// Resultaat: { kick: { C1: AudioBuffer }, ..., piano: { C4: AudioBuffer, ... } }
function loadSampleBuffers() {
  if (!sampleBuffersPromise) {
    const loadBuffer = (url) =>
      new Promise((resolve, reject) => {
        new Tone.ToneAudioBuffer(url, (buffer) => resolve(buffer.get()), reject);
      });

    sampleBuffersPromise = Promise.all(
      Object.entries(SAMPLE_URLS).map(async ([name, notes]) => {
        const loaded = await Promise.all(
          Object.entries(notes).map(async ([note, url]) => [
            note,
            await loadBuffer(url),
          ]),
        );
        return [name, Object.fromEntries(loaded)];
      }),
    )
      .then(Object.fromEntries)
      .catch((err) => {
        sampleBuffersPromise = null; // volgende keer opnieuw proberen
        throw err;
      });
  }
  return sampleBuffersPromise;
}

// Bouwt alle instrumenten in de audiocontext die op dat moment actief is: de gewone
// AudioContext bij live afspelen, of de OfflineContext tijdens de WAV-export.
function createInstrumentRack(buffers) {
  // Elke rack krijgt eigen ToneAudioBuffer-wrappers om de gedeelde AudioBuffers,
  // zodat het opruimen van de ene rack de samples van de andere niet kan wissen.
  const samplesFor = (name) =>
    Object.fromEntries(
      Object.entries(buffers[name]).map(([note, buffer]) => [
        note,
        new Tone.ToneAudioBuffer(buffer),
      ]),
    );

  const drum = (name, release) =>
    new Tone.Sampler({
      urls: samplesFor(name),
      envelope: { attack: 0.001, release },
    });

  const openHihatGain = new Tone.Gain(3.0).toDestination();
  const closedHihatGain = new Tone.Gain(2.5).toDestination();

  const bassFilter = new Tone.Filter({
    type: "lowpass",
    frequency: 1450,
    rolloff: -24,
    Q: 1,
  });
  const bassCompressor = new Tone.Compressor({
    threshold: -20,
    ratio: 4,
    attack: 0.01,
    release: 0.5,
  }).toDestination();

  const bass = new Tone.Sampler({ urls: samplesFor("bass"), release: 1.5 });
  bass.chain(bassFilter, bassCompressor);

  return {
    kick: drum("kick", 0.7).toDestination(),
    snare: drum("snare", 0.2).toDestination(),
    openhihat: drum("openhihat", 0.5).connect(openHihatGain),
    hihat: drum("hihat", 0.2).connect(closedHihatGain),
    cymbal: drum("cymbal", 0.6).toDestination(),
    tom: drum("tom", 0.3).toDestination(),
    bass,
    piano: new Tone.Sampler({
      urls: samplesFor("piano"),
      release: 1.5,
    }).toDestination(),
  };
}

// ---- WAV-bestand opbouwen ----
const WAV_BYTES_PER_SAMPLE = 2; // 16-bit PCM

function createWavHeader(dataBytes, sampleRate, numChannels) {
  const view = new DataView(new ArrayBuffer(44));
  const writeText = (offset, text) => {
    for (let i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };
  const blockAlign = numChannels * WAV_BYTES_PER_SAMPLE;

  writeText(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true); // grootte van het fmt-blok
  view.setUint16(20, 1, true); // 1 = PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true); // bytes per seconde
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, WAV_BYTES_PER_SAMPLE * 8, true);
  writeText(36, "data");
  view.setUint32(40, dataBytes, true);
  return view.buffer;
}

// Maakt een WAV van `loopCount` herhalingen van één gerenderde loop.
// `channels` is de render van één loop plus naklank (Float32Array per kanaal).
// De naklank van elke loop wordt bij het begin van de volgende loop opgeteld, en na
// de laatste loop klinkt alles uit tot het onder `silenceThreshold` zakt.
// Loops die er precies hetzelfde uitzien, worden maar één keer berekend en daarna
// herhaald in de Blob, zodat ook lange exports weinig geheugen kosten.
function buildLoopedWav(channels, sampleRate, loopSamples, loopCount, silenceThreshold) {
  const numChannels = channels.length;
  const renderLength = channels[0].length;
  const totalLength = (loopCount - 1) * loopSamples + renderLength;

  // Zet het stuk [start, end) van de uiteindelijke tijdlijn om naar 16-bit PCM
  function encodeRange(start, end) {
    const pcm = new Int16Array(Math.max(end - start, 0) * numChannels);
    let out = 0;

    for (let t = start; t < end; t++) {
      // Alle loops die op tijdstip t nog klinken
      const firstLoop = Math.max(
        0,
        Math.floor((t - renderLength) / loopSamples) + 1,
      );
      const lastLoop = Math.min(loopCount - 1, Math.floor(t / loopSamples));

      for (let c = 0; c < numChannels; c++) {
        let value = 0;
        for (let loop = firstLoop; loop <= lastLoop; loop++) {
          value += channels[c][t - loop * loopSamples];
        }
        value = Math.max(-1, Math.min(1, value));
        pcm[out++] = value < 0 ? value * 0x8000 : value * 0x7fff;
      }
    }
    return pcm;
  }

  // Vanaf deze loop is de naklank van alle eerdere loops al aanwezig en is elke loop gelijk
  const steadyFromLoop = Math.max(0, Math.ceil(renderLength / loopSamples) - 1);
  const parts = [];
  let steadyLoop = null;

  for (let loop = 0; loop < loopCount; loop++) {
    const start = loop * loopSamples;
    if (loop >= steadyFromLoop) {
      steadyLoop ??= encodeRange(start, start + loopSamples);
      parts.push(steadyLoop);
    } else {
      parts.push(encodeRange(start, start + loopSamples));
    }
  }

  // Naklank na de laatste loop, zonder de stilte aan het eind
  const tail = encodeRange(loopCount * loopSamples, totalLength);
  const threshold = silenceThreshold * 0x7fff;
  let tailEnd = tail.length;
  while (tailEnd > 0 && Math.abs(tail[tailEnd - 1]) <= threshold) tailEnd--;
  tailEnd = Math.ceil(tailEnd / numChannels) * numChannels; // alleen hele frames
  parts.push(tail.subarray(0, tailEnd));

  const dataBytes = parts.reduce((sum, part) => sum + part.byteLength, 0);
  return new Blob(
    [createWavHeader(dataBytes, sampleRate, numChannels), ...parts],
    { type: "audio/wav" },
  );
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  // Niet direct intrekken: sommige browsers starten de download pas na de klik
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

document.addEventListener("DOMContentLoaded", () => {
  const startButton = document.getElementById("homePageStartButton");
  const startScreen = document.getElementById("startScreen");
  const app = document.getElementById("app");

  // `once`: bij een dubbelklik wordt de sequencer niet twee keer opgebouwd
  startButton.addEventListener(
    "click",
    async () => {
      await Tone.start(); // start AudioContext (mag alleen na een klik)

      startScreen.style.display = "none";
      app.style.display = "flex";

      initSequencer();
    },
    { once: true },
  );
});

function initSequencer() {
  const gridLengthSelect = document.querySelector("#gridLength");
  let totalSteps = Number(gridLengthSelect.value);

  // Moet overeenkomen met .step (30px) en .row grid-gap (5px) in styles.css
  const STEP_WIDTH = 30;
  const STEP_GAP = 5;
  const STEP_PITCH = STEP_WIDTH + STEP_GAP; // px vanaf begin van een step tot begin van de volgende
  const STEP_NOTATION = "11n"; // Tone.js notatie voor de duur van één step

  const allStepsContainer = document.querySelector(".all-steps-container");
  allStepsContainer.style.setProperty("--total-steps", totalSteps);

  // Horizontale scrollbar synchroniseren
  const sequencer = document.querySelector(".sequencer");
  const sequencerScroll = document.querySelector(".sequencer-scroll");
  const fixedScrollbar = document.querySelector(".fixed-sequencer-scrollbar");
  const fixedScrollbarContent = document.querySelector(
    ".fixed-sequencer-scrollbar-content",
  );

  const drumStepsContainer = document.querySelector(".steps");
  const playheadBar = document.querySelector(".playhead-bar");
  const playheadContainer = document.querySelector(".playhead-container");
  const firstLabelColumn = document.querySelector(".label-column");
  const iconColumn = document.querySelector(".instrument-icon-column");

  let isSyncingScroll = false;

  // Auto-follow pauzeert zodra de gebruiker zelf scrolt, zodat je tijdens het afspelen
  // kunt rondkijken. Daarna pakt hij het na FOLLOW_RESUME_DELAY_MS weer op.
  const FOLLOW_RESUME_DELAY_MS = 1500;
  let followPausedUntil = 0;
  let isUserDraggingScrollbar = false;

  function pauseFollowing() {
    followPausedUntil = performance.now() + FOLLOW_RESUME_DELAY_MS;
  }

  // Houd de (sticky) playhead-balk precies boven het grid, ook bij scrollen en centreren
  function updatePlayheadBar() {
    const barRect = playheadBar.getBoundingClientRect();
    const stepsRect = drumStepsContainer.getBoundingClientRect();
    const labelsRect = firstLabelColumn.getBoundingClientRect();

    playheadContainer.style.width = `${stepsRect.width}px`;
    playheadContainer.style.transform = `translateX(${stepsRect.left - barRect.left}px)`;
    // Niet over de vaste labelkolom heen laten schuiven
    playheadBar.style.clipPath = `inset(0 0 0 ${labelsRect.right - barRect.left}px)`;
  }

  // Breedte en positie van de vaste scrollbar instellen
  function updateFixedScrollbar() {
    const rect = sequencer.getBoundingClientRect();

    fixedScrollbar.style.left = `${rect.left}px`;
    fixedScrollbar.style.width = `${rect.width}px`;

    fixedScrollbarContent.style.width = `${sequencerScroll.scrollWidth}px`;

    updatePlayheadBar();
  }

  // Scrollposities synchroniseren
  sequencerScroll.addEventListener("scroll", () => {
    updatePlayheadBar();
    if (isSyncingScroll) return;

    isSyncingScroll = true;
    fixedScrollbar.scrollLeft = sequencerScroll.scrollLeft;
    isSyncingScroll = false;
  });

  // Handmatig scrollen (muiswiel, touch, scrollbar slepen) pauzeert het volgen even
  sequencerScroll.addEventListener("wheel", pauseFollowing, { passive: true });
  sequencerScroll.addEventListener("touchmove", pauseFollowing, {
    passive: true,
  });
  fixedScrollbar.addEventListener("pointerdown", () => {
    isUserDraggingScrollbar = true;
    followPausedUntil = Infinity;
  });
  window.addEventListener("pointerup", () => {
    if (!isUserDraggingScrollbar) return;
    isUserDraggingScrollbar = false;
    pauseFollowing();
  });

  fixedScrollbar.addEventListener("scroll", () => {
    if (isSyncingScroll) return;

    isSyncingScroll = true;
    sequencerScroll.scrollLeft = fixedScrollbar.scrollLeft;
    isSyncingScroll = false;
  });

  // Bij wijzigingen in de gridbreedte opnieuw berekenen
  const scrollbarResizeObserver = new ResizeObserver(() => {
    updateFixedScrollbar();
  });

  scrollbarResizeObserver.observe(allStepsContainer);
  scrollbarResizeObserver.observe(sequencer);

  window.addEventListener("resize", updateFixedScrollbar);

  updateFixedScrollbar();

  // Samples alvast op de achtergrond laden, zodat de eerste keer starten snel gaat
  loadSampleBuffers().catch((err) =>
    console.error("Samples konden niet geladen worden:", err),
  );

  // ---- Grid: alle instrumentgroepen op één plek ----
  const pianoChords = {
    Am: ["A3", "C4", "E4"],
    G: ["G3", "B3", "D4"],
    F: ["F3", "A3", "C4"],
    D: ["D3", "F#3", "A3"],
    C: ["C3", "E3", "G3"],
  };

  // Per groep:
  // - container:   het element waar de rijen in komen
  // - rowNames:    de rijen van boven naar beneden (zelfde volgorde als de labels in index.html)
  // - activeClass: de class die een actieve step krijgt (bepaalt de kleur in styles.css)
  // - play:        hoe een actieve step in die rij klinkt
  // - rows:        wordt hieronder gevuld: { rijnaam: [step, step, ...] }
  const trackGroups = {
    drums: {
      container: drumStepsContainer,
      rowNames: ["snare", "openhihat", "hihat", "cymbal", "tom", "kick"],
      activeClass: (sound) => sound,
      play: (rack, sound, time, durations) =>
        rack[sound].triggerAttackRelease("C1", durations.short, time),
    },
    melody: {
      container: document.querySelector(".melody-steps"),
      rowNames: [
        "C6", "B5", "A5", "G5", "F5", "E5", "D5", "C5",
        "B4", "A4", "G4", "F4", "E4", "D4", "C4",
      ],
      activeClass: () => "melody-note",
      play: (rack, note, time, durations) =>
        rack.piano.triggerAttackRelease(note, durations.short, time),
    },
    chords: {
      container: document.querySelector(".piano-chord-steps"),
      rowNames: Object.keys(pianoChords),
      activeClass: () => "piano-chord",
      play: (rack, chord, time, durations) =>
        rack.piano.triggerAttackRelease(pianoChords[chord], durations.chord, time),
    },
    bass: {
      container: document.querySelector(".bass-steps"),
      rowNames: ["G3", "D3", "C3", "A2", "E2"],
      activeClass: () => "bass",
      play: (rack, note, time, durations) =>
        rack.bass.triggerAttackRelease(note, durations.short, time),
    },
  };

  function createStep(index, activeClass) {
    const step = document.createElement("div");
    step.classList.add("step");
    step.dataset.index = index; // gebruikt om de spelende step op te lichten

    step.addEventListener("click", () => {
      step.classList.toggle("active");
      step.classList.toggle(activeClass);
    });

    return step;
  }

  // Lege rijen aanmaken
  for (const group of Object.values(trackGroups)) {
    group.rows = {};
    group.rowElements = {};
    for (const name of group.rowNames) {
      const row = document.createElement("div");
      row.classList.add("row");
      group.container.appendChild(row);
      group.rowElements[name] = row;
      group.rows[name] = [];
    }
  }

  // Zorgt dat elke rij minstens `length` steps heeft en verbergt de steps daarna.
  // Verborgen steps blijven bestaan, zodat ze terugkomen als het grid weer groter wordt.
  function resizeGrid(length) {
    for (const group of Object.values(trackGroups)) {
      for (const name of group.rowNames) {
        const rowSteps = group.rows[name];

        for (let i = rowSteps.length; i < length; i++) {
          const step = createStep(i, group.activeClass(name));
          group.rowElements[name].appendChild(step);
          rowSteps.push(step);
        }

        rowSteps.forEach((step, index) => {
          step.style.display = index < length ? "" : "none";
        });
      }
    }
  }

  resizeGrid(totalSteps);

  // Zet de steps uit `tracks` aan: { groep: { rijnaam: [stepnummers] } }.
  // Zelfde formaat als in de presets en de opgeslagen beats. Onbekende rijen en
  // stepnummers buiten het grid worden overgeslagen.
  function activateSteps(tracks, ...extraClasses) {
    for (const [groupName, group] of Object.entries(trackGroups)) {
      const savedRows = tracks?.[groupName];
      if (!savedRows || typeof savedRows !== "object") continue;

      for (const name of group.rowNames) {
        const indices = savedRows[name];
        if (!Array.isArray(indices)) continue;

        for (const index of indices) {
          if (Number.isInteger(index) && index >= 0 && index < totalSteps) {
            group.rows[name][index].classList.add(
              "active",
              group.activeClass(name),
              ...extraClasses,
            );
          }
        }
      }
    }
  }

  function clearAllSteps() {
    for (const group of Object.values(trackGroups)) {
      for (const name of group.rowNames) {
        for (const step of group.rows[name]) {
          step.classList.remove("active", "preset", group.activeClass(name));
        }
      }
    }
  }

  let isPlaying = false;
  let tempo; // BPM, startwaarde komt van de BPM-slider in index.html
  let instruments = null; // live instrumenten (zie createInstrumentRack)
  let currentStep = 0; // volgende step die geluid triggert
  let playheadStep = 0; // door de gebruiker gekozen startpunt (sleepbare handle)
  // Loop: steps 1..loopEnd worden afgespeeld, daarna terug naar step 1. Het eindpunt ligt
  // altijd op een stepgrens (einde van step `loopEnd`). Zolang het gelijk is aan het
  // grideinde volgt het de gridlengte mee en blijft de groene stip verborgen.
  let loopEnd = totalSteps;
  let loopEndFollowsGrid = true;
  let runStartStep = 0; // step waar de huidige afspeelronde begon (voor de rode lijn)
  let animationFrame;
  let hasScheduledRepeat = false;
  let isPaused = false;

  // Presets in hetzelfde formaat als een opgeslagen beat: { groep: { rijnaam: [stepnummers] } }
  const presets = {
    1: {
      name: "Classic Beat",
      tracks: {
        drums: {
          snare: [3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31],
          openhihat: [0, 7, 15, 23],
          hihat: [2, 6, 10, 14, 18, 22, 26, 30],
          cymbal: [1, 29, 31],
          tom: [3, 4, 7, 8, 11, 12, 15, 16, 19, 20, 23, 24, 27, 28],
          kick: [6, 14, 22, 30],
        },
        melody: {
          C5: [15],
          B4: [16, 25],
          A4: [19, 22],
          G4: [3, 7, 11, 13, 27],
          E4: [1],
          C4: [0],
        },
        chords: {
          G: [11],
          D: [19],
          C: [3, 27],
        },
      },
    },
    2: {
      name: "Rap Beat",
      tracks: {
        drums: {
          snare: [4, 12, 20, 28],
          openhihat: [6, 14, 22, 30],
          hihat: [2, 10, 18, 26],
          tom: [0, 8, 16, 24],
          kick: [3, 11, 19, 27],
        },
        melody: {
          A5: [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20],
          G5: [22, 24, 26, 28, 30],
          E5: [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30],
          C5: [0, 2, 4, 6, 8, 10, 12, 14],
          B4: [16, 18, 20, 22, 24, 26, 28, 30],
        },
      },
    },
  };

  function activatePreset(presetId) {
    const preset = presets[presetId];
    if (!preset) return;

    clearAllSteps();
    activateSteps(preset.tracks, "preset");
  }

  gridLengthSelect.addEventListener("change", () => {
    totalSteps = Number(gridLengthSelect.value);
    resizeGrid(totalSteps);
    allStepsContainer.style.setProperty("--total-steps", totalSteps);

    renderPlayheadNumbers();
    loopEndInput.max = totalSteps;

    // Loop-eindpunt volgt het grideinde, of wordt ingekort als het grid kleiner wordt.
    // setLoopEnd houdt ook de playhead binnen de loop.
    if (loopEndFollowsGrid || loopEnd > totalSteps) {
      setLoopEnd(totalSteps);
    }
  });

  // Rode afspeellijn: staat in het drumgrid, maar is zo hoog als alle grids samen
  const currentStepLine = document.createElement("div");
  currentStepLine.classList.add("current-step");
  drumStepsContainer.appendChild(currentStepLine);
  currentStepLine.style.height = `${allStepsContainer.offsetHeight}px`;

  function animateStepLine() {
    const secondsPerStep = Tone.Time(STEP_NOTATION).toSeconds();
    const stepsPlayed = Tone.Transport.seconds / secondsPerStep; // audio tijd
    // De eerste ronde start op runStartStep; daarna loopt hij steeds van 0 tot loopEnd
    const played = runStartStep + stepsPlayed;
    const position = played < loopEnd ? played : (played - loopEnd) % loopEnd;

    currentStepLine.style.left = `${position * STEP_PITCH}px`;
    followPlayhead(position * STEP_PITCH);
    animationFrame = requestAnimationFrame(animateStepLine);
  }

  // Laat het zichtbare grid de rode lijn volgen: de lijn blijft op het midden van
  // het zichtbare gridgedeelte staan en het grid schuift eronder door. Aan het begin
  // en eind van het grid kan niet verder gescrold worden (clamp), waardoor de lijn
  // daar vanzelf weer zelf beweegt.
  function followPlayhead(lineLeftInSteps) {
    if (performance.now() < followPausedUntil) return;

    const visibleLeft = firstLabelColumn.getBoundingClientRect().right;
    const visibleRight = iconColumn.getBoundingClientRect().left;
    const viewCenter = (visibleLeft + visibleRight) / 2;

    const lineViewX =
      drumStepsContainer.getBoundingClientRect().left + lineLeftInSteps;
    const maxScroll = sequencerScroll.scrollWidth - sequencerScroll.clientWidth;
    const target = sequencerScroll.scrollLeft + (lineViewX - viewCenter);

    sequencerScroll.scrollLeft = Math.min(Math.max(target, 0), maxScroll);
  }

  // ---- Playhead: sleepbare startpositie ----
  const playheadTrack = document.querySelector(".playhead-track");
  const playheadHandle = document.querySelector(".playhead-handle");
  const playheadNumbers = document.querySelector(".playhead-numbers");
  const loopEndMarker = document.querySelector(".loop-end-marker");
  const loopEndInput = document.querySelector("#loopEndInput");
  const PLAYHEAD_NUMBER_INTERVAL = 8; // stepnummer boven elke 8e step

  // Nummer boven step 8, 16, 24, ... (gecentreerd boven de step zelf)
  function renderPlayheadNumbers() {
    playheadNumbers.innerHTML = "";
    for (
      let n = PLAYHEAD_NUMBER_INTERVAL;
      n <= totalSteps;
      n += PLAYHEAD_NUMBER_INTERVAL
    ) {
      const label = document.createElement("span");
      label.textContent = n;
      label.style.left = `${(n - 1) * STEP_PITCH}px`;
      playheadNumbers.appendChild(label);
    }
  }

  function updateLoopEndMarker() {
    loopEndInput.value = loopEnd;
    loopEndMarker.style.display = loopEndFollowsGrid ? "none" : "block";
    // Midden van de ruimte tussen step `loopEnd` en de volgende
    loopEndMarker.style.left = `${loopEnd * STEP_PITCH - STEP_GAP / 2}px`;
  }

  // Zet het loop-eindpunt: loopEnd = nummer van de laatste step in de loop (1-gebaseerd)
  function setLoopEnd(value) {
    const next = Math.min(Math.max(Math.round(value), 1), totalSteps);
    const changed = next !== loopEnd;

    loopEnd = next;
    loopEndFollowsGrid = loopEnd === totalSteps;
    updateLoopEndMarker();

    if (!changed) return;

    // Playhead mag niet voorbij het eindpunt staan
    if (playheadStep >= loopEnd) setPlayheadStep(loopEnd - 1);
    seekToPlayhead(); // lopende afspeelronde opnieuw laten beginnen met de nieuwe loop
  }

  // Numeriek invoeren: pas bij change (Enter/focus kwijt/pijltjes), niet bij elke toetsaanslag
  loopEndInput.addEventListener("change", () => {
    const value = parseInt(loopEndInput.value, 10);
    if (Number.isNaN(value)) {
      loopEndInput.value = loopEnd;
      return;
    }
    setLoopEnd(value);
  });

  renderPlayheadNumbers();
  updateLoopEndMarker();

  function clearPlayingHighlights() {
    document.querySelectorAll(".step.playing").forEach((step) => {
      step.classList.remove("playing");
    });
  }

  // Bereid een afspeelronde voor die op `step` begint
  function prepareRun(step) {
    currentStep = step;
    runStartStep = step;
  }

  // Zet het startpunt (snapt altijd naar het begin van een step, binnen de loop)
  function setPlayheadStep(step) {
    playheadStep = Math.min(Math.max(step, 0), loopEnd - 1);
    playheadHandle.style.left = `${playheadStep * STEP_PITCH}px`;
  }

  // Laat de sequencer vanaf het gekozen startpunt (verder)gaan
  function seekToPlayhead() {
    clearPlayingHighlights();

    if (isPlaying) {
      Tone.Transport.stop();
      prepareRun(playheadStep);
      Tone.Transport.start();
    } else {
      if (isPaused) Tone.Transport.stop(); // hervatten begint dan op het nieuwe startpunt
      prepareRun(playheadStep);
      currentStepLine.style.left = `${playheadStep * STEP_PITCH}px`;
    }
  }

  function stepFromPointer(event) {
    const x = event.clientX - playheadTrack.getBoundingClientRect().left;
    return Math.floor(x / STEP_PITCH);
  }

  let isDraggingPlayhead = false;

  playheadTrack.addEventListener("pointerdown", (event) => {
    isDraggingPlayhead = true;
    playheadTrack.setPointerCapture(event.pointerId);
    event.preventDefault();

    const before = playheadStep;
    setPlayheadStep(stepFromPointer(event));
    // Tijdens afspelen pas bij loslaten springen, anders stottert het geluid
    if (!isPlaying && playheadStep !== before) seekToPlayhead();
  });

  playheadTrack.addEventListener("pointermove", (event) => {
    if (!isDraggingPlayhead) return;

    const before = playheadStep;
    setPlayheadStep(stepFromPointer(event));
    if (!isPlaying && playheadStep !== before) seekToPlayhead();
  });

  function endPlayheadDrag() {
    if (!isDraggingPlayhead) return;
    isDraggingPlayhead = false;
    if (isPlaying) seekToPlayhead();
  }

  playheadTrack.addEventListener("pointerup", endPlayheadDrag);
  playheadTrack.addEventListener("pointercancel", endPlayheadDrag);

  // Live instrumenten: pas bouwen zodra de samples binnen zijn
  async function initInstruments() {
    instruments = createInstrumentRack(await loadSampleBuffers());
  }

  // Nootlengtes in seconden bij het huidige tempo. Vooraf omrekenen is nodig voor de
  // export: de OfflineContext heeft een eigen Transport (altijd 120 BPM).
  function getNoteDurations() {
    return {
      short: Tone.Time("8n").toSeconds(),
      chord: Tone.Time("2n").toSeconds(), // langere akkoorden
    };
  }

  // Speelt alle actieve steps op positie `index` af op tijdstip `time` (seconden).
  // Gedeeld door de live sequencer en de WAV-export, zodat die altijd hetzelfde klinken.
  // Geeft true terug als er iets klonk.
  function triggerStep(rack, index, time, durations) {
    let triggered = false;

    for (const group of Object.values(trackGroups)) {
      for (const name of group.rowNames) {
        if (group.rows[name][index]?.classList.contains("active")) {
          group.play(rack, name, time, durations);
          triggered = true;
        }
      }
    }

    return triggered;
  }

  // ---- Afspeelknoppen ----
  const startStopButton = document.getElementById("btnStart");
  const btnPause = document.getElementById("btnPause");
  const PAUSE_LABEL = '<i class="fas fa-pause icon-pause"></i> Pauze';
  const RESUME_LABEL = '<i class="fas fa-play icon-pause"></i> Hervat';
  const LOADING_ALERT_MIN_MS = 1000; // laadmelding blijft minstens zo lang zichtbaar

  // Start altijd (opnieuw) vanaf het gekozen startpunt, ook na pauze
  async function startPlayback() {
    if (Tone.context.state !== "running") {
      await Tone.start();
    }

    if (!instruments) {
      await initInstruments();
    }

    // Schedule playback pas 1x
    if (!hasScheduledRepeat) {
      Tone.Transport.scheduleRepeat((time) => {
        // Verwijder 'playing' van vorige step
        const previousStep = (currentStep - 1 + loopEnd) % loopEnd;
        const previousSteps = document.querySelectorAll(
          `.step[data-index="${previousStep}"]`,
        );
        previousSteps.forEach((step) => step.classList.remove("playing"));

        // Voeg 'playing' toe aan huidige step
        const currentSteps = document.querySelectorAll(
          `.step[data-index="${currentStep}"].active`,
        );
        currentSteps.forEach((step) => step.classList.add("playing"));

        if (!isPlaying) return;

        if (triggerStep(instruments, currentStep, time, getNoteDurations())) {
          enableRecordButtonOnce();
        }

        currentStep = (currentStep + 1) % loopEnd;
      }, STEP_NOTATION);
      hasScheduledRepeat = true;
    }

    // Eventuele lopende of gepauzeerde run eerst netjes stoppen
    Tone.Transport.stop();
    cancelAnimationFrame(animationFrame);
    clearPlayingHighlights();

    isPlaying = true;
    isPaused = false;
    prepareRun(playheadStep);
    Tone.Transport.bpm.value = tempo;
    Tone.Transport.start();
    animationFrame = requestAnimationFrame(animateStepLine);

    btnPause.innerHTML = PAUSE_LABEL; // kan "Hervat" zijn na een pauze
  }

  startStopButton.addEventListener("click", async () => {
    const loadingAlert = document.getElementById("loading-alert");

    try {
      // De eerste keer: laadmelding tonen tot de instrumenten klaar zijn (minimaal even,
      // zodat hij niet alleen kort knippert)
      if (!instruments) {
        loadingAlert.classList.remove("hidden");
        const minimumVisible = new Promise((resolve) =>
          setTimeout(resolve, LOADING_ALERT_MIN_MS),
        );
        await Promise.all([initInstruments(), minimumVisible]);
      }

      await startPlayback();
    } catch (err) {
      console.error("Fout bij starten:", err);
    } finally {
      loadingAlert.classList.add("hidden");
    }
  });

  btnPause.addEventListener("click", () => {
    if (isPlaying && !isPaused) {
      isPaused = true;
      isPlaying = false;
      Tone.Transport.pause();
      cancelAnimationFrame(animationFrame);
      btnPause.innerHTML = RESUME_LABEL;
    } else if (isPaused) {
      isPaused = false;
      isPlaying = true;
      Tone.Transport.start("+0.1"); // hervat vanaf de huidige positie, mini delay voor betere timing
      animationFrame = requestAnimationFrame(animateStepLine);
      btnPause.innerHTML = PAUSE_LABEL;
    }
    clearPlayingHighlights();
  });

  document.getElementById("btnStop").addEventListener("click", () => {
    isPlaying = false;
    isPaused = false;
    btnPause.innerHTML = PAUSE_LABEL;
    Tone.Transport.stop();
    cancelAnimationFrame(animationFrame);
    prepareRun(playheadStep); // stop = terug naar het gekozen startpunt
    currentStepLine.style.left = `${playheadStep * STEP_PITCH}px`;
    clearPlayingHighlights();
  });

  // ---- Presets & reset ----
  const presetToggle = document.querySelector(".dropdown-preset-toggle");
  const presetLinks = document.querySelectorAll(".dropdown-preset-content a");

  // Toont de gekozen preset in het menu; zonder link gaat het terug naar "Preset"
  function showSelectedPreset(link = null) {
    const label = link ? presets[link.dataset.preset].name : "Preset";
    presetToggle.innerHTML = `<i class="fas fa-magic icon-preset"></i> ${label} <i class="fas fa-caret-down"></i>`;
    presetLinks.forEach((el) => el.classList.toggle("active", el === link));
  }

  presetLinks.forEach((link) => {
    link.addEventListener("click", (e) => {
      e.preventDefault();
      activatePreset(link.dataset.preset);
      showSelectedPreset(link);
    });
  });

  document.getElementById("btnResetAll").addEventListener("click", () => {
    clearAllSteps();
    showSelectedPreset();
    clearPlayingHighlights();
  });

  // ---- BPM ----
  // Min, max en startwaarde staan in index.html (#bpmSlider)
  const bpmSlider = document.getElementById("bpmSlider");
  const bpmValue = document.getElementById("bpmValue");

  function applyTempoFromSlider() {
    tempo = Number(bpmSlider.value);
    bpmValue.textContent = tempo;
    Tone.Transport.bpm.value = tempo;
  }

  applyTempoFromSlider();

  bpmSlider.addEventListener("input", () => {
    applyTempoFromSlider();
    clearPlayingHighlights();

    // Lopende afspeelronde opnieuw starten vanaf het startpunt in het nieuwe tempo
    if (isPlaying) {
      Tone.Transport.stop();
      prepareRun(playheadStep);
      Tone.Transport.start();
    }
  });

  // OPNEEM/DOWNLOAD FUNCTIE
  // De beat wordt niet live opgenomen maar offline gerenderd: sneller dan realtime,
  // sample-nauwkeurig en onafhankelijk van wat er op dat moment afspeelt.
  const EXPORT_TAIL_SECONDS = 3; // ruimte om uit te klinken (akkoord "2n" + release 1.5s)
  const EXPORT_SILENCE_THRESHOLD = 1 / 2048; // stillere naklank aan het eind wordt afgeknipt
  const EXPORT_FILENAME = "mijn-beat.wav";

  // Rendert step 1 t/m het loop-eindpunt (of de laatste step) en herhaalt dat loopCount keer
  async function renderBeatToWav(loopCount) {
    const stepsPerLoop = loopEnd;
    const stepSeconds = Tone.Time(STEP_NOTATION).toSeconds(); // bij het huidige tempo
    const durations = getNoteDurations();
    const sampleRate = Tone.getContext().sampleRate;
    const loopSamples = Math.round(stepsPerLoop * stepSeconds * sampleRate);
    const buffers = await loadSampleBuffers();

    // Eén loop renderen is genoeg: elke herhaling klinkt precies hetzelfde.
    // De steps worden in deze callback in één keer uitgelezen, dus latere klikken in
    // het grid hebben geen invloed meer op deze export.
    const rendered = await Tone.Offline(
      () => {
        const rack = createInstrumentRack(buffers);
        for (let i = 0; i < stepsPerLoop; i++) {
          triggerStep(rack, i, i * stepSeconds, durations);
        }
      },
      stepsPerLoop * stepSeconds + EXPORT_TAIL_SECONDS,
      2,
      sampleRate,
    );

    return buildLoopedWav(
      [rendered.getChannelData(0), rendered.getChannelData(1)],
      sampleRate,
      loopSamples,
      loopCount,
      EXPORT_SILENCE_THRESHOLD,
    );
  }

  const loopCountSlider = document.getElementById("loopCount");
  const loopValueDisplay = document.getElementById("loopValue");

  function updateLoopCountLabel() {
    const loopCount = parseInt(loopCountSlider.value, 10);
    loopValueDisplay.textContent = `${loopCount} ${loopCount === 1 ? "loop" : "loops"}`;
  }

  loopCountSlider.addEventListener("input", updateLoopCountLabel);
  updateLoopCountLabel();

  const recordButton = document.getElementById("recordDownloadBtn");
  recordButton.disabled = true;
  recordButton.title = "You can't record something you havent heard.";

  recordButton.addEventListener("click", async () => {
    // Dubbelklikken start geen tweede export
    if (recordButton.disabled) return;

    const originalLabel = recordButton.textContent;
    recordButton.disabled = true;
    recordButton.textContent = "⏳ Rendering...";

    try {
      const wav = await renderBeatToWav(parseInt(loopCountSlider.value, 10));
      downloadBlob(wav, EXPORT_FILENAME);
    } catch (err) {
      console.error("Fout bij exporteren:", err);
    } finally {
      recordButton.textContent = originalLabel;
      recordButton.disabled = false;
    }
  });

  // ---- BEAT OPSLAAN & OPENEN ----
  // Eén formaat voor zowel het JSON-bestand als het automatisch onthouden in de browser:
  // {
  //   app: "beat-sequencer", version: 1,
  //   gridLength: 64, bpm: 120, loopEnd: 48 (null = tot het einde van het grid), loopCount: 2,
  //   tracks: { drums: { kick: [0, 8, ...] }, melody: { C5: [...] }, chords: {...}, bass: {...} }
  // }
  // Per rij worden alleen de nummers (0-gebaseerd) van de actieve steps bewaard.
  const BEAT_APP_ID = "beat-sequencer";
  const BEAT_FILE_VERSION = 1;
  const BEAT_FILE_NAME = "mijn-beat.json";
  const AUTOSAVE_KEY = "beat-sequencer:autosave";
  const AUTOSAVE_DELAY_MS = 500;

  // De huidige beat als gewoon object (alleen wat binnen de gridlengte zichtbaar is)
  function getBeatState() {
    const tracks = {};

    for (const [groupName, group] of Object.entries(trackGroups)) {
      tracks[groupName] = {};
      for (const name of group.rowNames) {
        const activeSteps = [];
        for (let i = 0; i < totalSteps; i++) {
          if (group.rows[name][i].classList.contains("active")) activeSteps.push(i);
        }
        if (activeSteps.length > 0) tracks[groupName][name] = activeSteps;
      }
    }

    return {
      app: BEAT_APP_ID,
      version: BEAT_FILE_VERSION,
      gridLength: totalSteps,
      bpm: tempo,
      loopEnd: loopEndFollowsGrid ? null : loopEnd,
      loopCount: parseInt(loopCountSlider.value, 10),
      tracks,
    };
  }

  function isBeatState(state) {
    return (
      state !== null &&
      typeof state === "object" &&
      state.app === BEAT_APP_ID &&
      state.tracks !== null &&
      typeof state.tracks === "object"
    );
  }

  // Zet een opgeslagen beat terug in het grid en de instellingen.
  // Onbekende of ongeldige onderdelen worden overgeslagen in plaats van alles te laten mislukken.
  function applyBeatState(state) {
    if (!isBeatState(state)) {
      throw new Error("Dit is geen beat van deze sequencer");
    }

    // Gridlengte: de kleinste beschikbare lengte waar de beat in past.
    // Via het change-event lopen alle bestaande grid-aanpassingen gewoon mee.
    const gridLengths = [...gridLengthSelect.options].map((o) => Number(o.value));
    const wantedLength = Number(state.gridLength) || gridLengths[0];
    const gridLength =
      gridLengths.find((length) => length >= wantedLength) ??
      gridLengths[gridLengths.length - 1];

    if (gridLength !== totalSteps) {
      gridLengthSelect.value = gridLength;
      gridLengthSelect.dispatchEvent(new Event("change"));
    }

    // Steps
    clearAllSteps();
    showSelectedPreset();
    clearPlayingHighlights();
    activateSteps(state.tracks);

    // BPM: de slider begrenst zelf op min/max, het input-event doet de rest
    if (Number.isFinite(state.bpm)) {
      bpmSlider.value = state.bpm;
      bpmSlider.dispatchEvent(new Event("input"));
    }

    // Loop-eindpunt (null = volgt het einde van het grid)
    setLoopEnd(Number.isFinite(state.loopEnd) ? state.loopEnd : totalSteps);

    // Aantal loops voor de WAV-export
    if (Number.isFinite(state.loopCount)) {
      loopCountSlider.value = state.loopCount;
      updateLoopCountLabel();
    }
  }

  // -- Manier 1: als JSON-bestand opslaan en openen --
  const beatFileInput = document.getElementById("beatFileInput");

  // Lijsten met stepnummers op één regel houden, zodat het bestand leesbaar blijft
  function formatBeatJson(state) {
    return JSON.stringify(state, null, 2).replace(
      /\[\s*([\d,\s]*?)\s*\]/g,
      (_, numbers) => `[${numbers.split(/\s*,\s*/).join(", ")}]`,
    );
  }

  document.getElementById("btnSaveBeat").addEventListener("click", () => {
    const json = formatBeatJson(getBeatState());
    downloadBlob(new Blob([json], { type: "application/json" }), BEAT_FILE_NAME);
  });

  document.getElementById("btnOpenBeat").addEventListener("click", () => {
    beatFileInput.click(); // opent het bestandskeuzevenster
  });

  beatFileInput.addEventListener("change", async () => {
    const file = beatFileInput.files[0];
    beatFileInput.value = ""; // zodat hetzelfde bestand later nog eens gekozen kan worden
    if (!file) return;

    try {
      applyBeatState(JSON.parse(await file.text()));
      saveToBrowser(); // de geopende beat is meteen ook de onthouden beat
    } catch (err) {
      console.error("Fout bij openen van beat:", err);
      alert(
        "Dit bestand kon niet geopend worden. Kies een .json-bestand dat met deze beat sequencer is opgeslagen.",
      );
    }
  });

  // -- Manier 2: automatisch onthouden in de browser (localStorage) --
  // localStorage blijft bewaard na het sluiten van de browser, totdat de gebruiker
  // de sitegegevens wist. Het is per website, dus elke bezoeker heeft zijn eigen beat.
  let autosaveTimer = null;

  function saveToBrowser() {
    clearTimeout(autosaveTimer);
    autosaveTimer = null;
    try {
      localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(getBeatState()));
    } catch (err) {
      // Bijv. privé-venster of opslag vol: de app blijft gewoon werken
      console.warn("Beat kon niet in de browser bewaard worden:", err);
    }
  }

  // Wacht even tot de gebruiker klaar is met klikken/slepen en sla dan één keer op
  function scheduleAutosave() {
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(saveToBrowser, AUTOSAVE_DELAY_MS);
  }

  function restoreFromBrowser() {
    try {
      const saved = localStorage.getItem(AUTOSAVE_KEY);
      if (saved) applyBeatState(JSON.parse(saved));
    } catch (err) {
      console.warn("Onthouden beat kon niet teruggezet worden:", err);
    }
  }

  // Eerst terugzetten, pas daarna gaan luisteren: anders zou het terugzetten zelf
  // (dat change/input-events afvuurt) meteen weer een save starten.
  restoreFromBrowser();

  // Bijna elke klik of wijziging in de app kan de beat veranderen (steps, reset, preset,
  // BPM, gridlengte, loop-eindpunt, ...). Daarom luisteren we op de hele app in plaats
  // van in elke knop apart; een overbodige save kost niets.
  const appElement = document.getElementById("app");
  ["click", "input", "change"].forEach((type) =>
    appElement.addEventListener(type, scheduleAutosave),
  );

  // Tabblad wordt gesloten terwijl er nog een save klaarstaat: die meteen uitvoeren
  window.addEventListener("pagehide", () => {
    if (autosaveTimer) saveToBrowser();
  });
}
