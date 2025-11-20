// ============================================================================
// STATE
// ============================================================================

const state = {
  // BLE
  device: null,
  characteristic: null,
  bleConnected: false,
  bleBuffer: '',
  bytesReceived: 0,
  linesParsed: 0,
  lastPayload: '',
  recentLines: [],
  maxRecentLines: 200,
  
  // Audio
  audioStarted: false,
  
  // Test mode
  testMode: false,
  
  // Calibration
  calibrating: false,
  calibrationSamples: [],
  calibrationMaxSamples: 100,
  
  // Latest sensor data
  latestData: {
    ts_ms: 0,
    env_mv: 0,
    d_env: 0,
    jerk: 0,
    burst: 0,
    zcr: 0,
    gate: 0
  },
  
  // Current mode
  currentMode: 'setup' // 'setup' or 'performance'
};

// Client-side derived metrics for 2-field data
let prevEnv = 0;
let prevDEnv = 0;
let prevTs = 0;
const envHistory = [];
const envHistoryMax = 50;

// Audio globals
let piano = null;
let gestureMapper = null;
let effectsChain = null;

// ============================================================================
// RNBO EFFECTS CHAIN
// ============================================================================

class RNBOEffectsChain {
  constructor() {
    this.effects = [];
    this.enabled = false;
    this.wetDry = 50;
    this.inputNode = null;
    this.outputNode = null;
  }
  
  async initialize() {
    try {
      // Define effects from the available RNBO patches
      const effectPatches = [
        { name: 'Chorus', file: '/rnbo.chorus.json' },
        { name: 'Flanger', file: '/rnbo.flanger.json' },
        { name: 'Wah Wah', file: '/rnbo.wahwah.json' },
        { name: 'Ring Mod', file: '/rnbo.ringmod.json' },
        { name: 'Plate Reverb', file: '/rnbo.platereverb.json' },
        { name: 'Vibrato', file: '/rnbo.vibrato.json' },
        { name: 'Overdrive', file: '/rnbo.overdrive.json' },
        { name: 'Pitch Shifter', file: '/rnbo.pitchshifter.json' },
        { name: 'Tremolo', file: '/rnbo.tremolo.json' },
        { name: 'Filter Delay', file: '/rnbo.filterdelay.json' },
        { name: 'Freezer', file: '/rnbo.freezer.json' },
        { name: 'Octaver', file: '/rnbo.octaver.json' },
        { name: 'Looper', file: '/rnbo.looper.json' },
        { name: 'Freq Shifter', file: '/rnbo.freqshifter.json' }
      ];
      
      this.effects = effectPatches.map((patch, index) => ({
        name: patch.name,
        file: patch.file,
        enabled: false,
        wetDry: 50,
        index: index,
        gestureValue: 'envNorm',
        gestureThreshold: 0.3
      }));
      
      // Create Tone.js nodes for routing
      this.inputNode = new Tone.Gain(1);
      this.outputNode = new Tone.Gain(1);
      
      // Direct connection for now (bypass)
      this.inputNode.connect(this.outputNode);
      this.outputNode.toDestination();
      
      appendLog(`[RNBO] Initialized with ${this.effects.length} effects`);
    } catch (error) {
      appendLog(`[RNBO] Error loading effects: ${error.message}`);
    }
  }
  
  connect(source) {
    if (!this.inputNode) {
      appendLog('[RNBO] Chain not initialized, cannot connect');
      return;
    }
    source.connect(this.inputNode);
    appendLog('[RNBO] Audio source connected to effects chain');
  }
  
  setEffectEnabled(index, enabled) {
    if (this.effects[index]) {
      this.effects[index].enabled = enabled;
      appendLog(`[RNBO] Effect ${index}: ${enabled ? 'Enabled' : 'Disabled'}`);
    }
  }
  
  setEffectWetDry(index, wetDry) {
    if (this.effects[index]) {
      this.effects[index].wetDry = wetDry;
      appendLog(`[RNBO] Effect ${index}: wet/dry set to ${wetDry}%`);
    }
  }
  
  updateFromGestures({ envNorm, burstNorm, jerkNorm, motionState }) {
    if (!this.enabled) return;
    
    // Update all effects based on gestures
    this.effects.forEach((effect, index) => {
      const gestureValue = effect.gestureValue;
      const gestureThreshold = effect.gestureThreshold;
      
      // Calculate gesture intensity
      let intensity = 0;
      if (gestureValue === 'envNorm') intensity = envNorm;
      if (gestureValue === 'burstNorm') intensity = burstNorm;
      if (gestureValue === 'jerkNorm') intensity = jerkNorm;
      
      // Apply threshold
      if (intensity < gestureThreshold) return;
      
      // Update effect parameters
      const newEnabled = motionState === 'wild' || motionState === 'active';
      const newWetDry = Math.max(0, Math.min(100, 50 + (intensity - gestureThreshold) * 20));
      
      this.setEffectEnabled(index, newEnabled);
      this.setEffectWetDry(index, newWetDry);
    });
  }
}

// ============================================================================
// JUST-INTONATION PIANO
// ============================================================================

class JustPiano {
  constructor() {
    // Just intonation ratios (12-tone)
    this.ratios = [
      1/1,      // Unison
      16/15,    // Minor second
      9/8,      // Major second
      6/5,      // Minor third
      5/4,      // Major third
      4/3,      // Perfect fourth
      45/32,    // Tritone
      3/2,      // Perfect fifth
      8/5,      // Minor sixth
      5/3,      // Major sixth
      9/5,      // Minor seventh
      15/8      // Major seventh
    ];
    
    // Base frequencies for each key
    this.baseFrequencies = {
      'C': 130.81,  // C3
      'D': 146.83,
      'E': 164.81,
      'F': 174.61,
      'G': 196.00,
      'A': 220.00,
      'B': 246.94
    };
    
    this.currentBaseKey = 'C';
    
    // Create synth - DO NOT connect to destination
    this.synth = new Tone.PolySynth(Tone.Synth, {
      oscillator: { type: 'sine' },
      envelope: {
        attack: 0.005,
        decay: 0.3,
        sustain: 0.2,
        release: 1.5
      },
      volume: -6
    });
    
    // Connection happens in startAudio() through effects chain
    
    this.log('JustPiano initialized');
  }
  
  setBaseKey(key) {
    this.currentBaseKey = key;
    this.log(`Base key set to ${key}`);
  }
  
  getJustFrequency(degree, octave) {
    const baseFreq = this.baseFrequencies[this.currentBaseKey];
    const ratio = this.ratios[degree % 12];
    const octaveMultiplier = Math.pow(2, octave - 3);
    return baseFreq * ratio * octaveMultiplier;
  }
  
  playCluster({ size, register, density, velocity }) {
    const registerRanges = {
      low: { min: 1, max: 3 },
      mid: { min: 2, max: 4 },
      high: { min: 3, max: 5 }
    };
    
    const range = registerRanges[register] || registerRanges.mid;
    
    // Generate cluster
    const notes = [];
    const usedDegrees = new Set();
    
    for (let i = 0; i < size; i++) {
      // Density affects interval spacing
      // Low density = wide jumps, high density = tight clusters
      let degree;
      if (density > 70) {
        // Tight cluster - consecutive or close degrees
        degree = Math.floor(Math.random() * 5);
      } else if (density > 40) {
        // Medium spacing
        degree = Math.floor(Math.random() * 8);
      } else {
        // Wide spacing - any degree
        degree = Math.floor(Math.random() * 12);
      }
      
      // Avoid exact duplicates in same octave
      const degreeKey = degree;
      if (usedDegrees.has(degreeKey) && usedDegrees.size < 12) {
        i--;
        continue;
      }
      usedDegrees.add(degreeKey);
      
      const octave = range.min + Math.floor(Math.random() * (range.max - range.min + 1));
      const freq = this.getJustFrequency(degree, octave);
      notes.push(freq);
    }
    
    // Play all notes
    const duration = 1.0 + (Math.random() * 0.5); // Vary duration slightly
    const vel = Math.max(0.3, Math.min(1.0, velocity));
    
    notes.forEach(freq => {
      this.synth.triggerAttackRelease(freq, duration, undefined, vel);
    });
    
    this.log(`Cluster: ${notes.length} notes, vel=${vel.toFixed(2)}, dur=${duration.toFixed(2)}s`);
  }
  
  log(msg) {
    appendLog(`[Piano] ${msg}`);
  }
}

// ============================================================================
// GESTURE MAPPER
// ============================================================================

class GestureMapper {
  constructor(piano) {
    this.piano = piano;
    
    // Settings (updated by sliders)
    this.clusterSize = 5;
    this.register = 'mid';
    this.density = 50;
    this.rateSens = 70;
    this.densitySens = 60;
    this.velocitySens = 80;
    
    // XIAO sends env_mv ≈ 0–20; we scale this for mapping
    this.sensitivity = 20.0; // starting point, can still be overridden by slider
    this.threshold = 5;      // in raw mV; above resting noise (~2–3 mV)
    
    // Timing
    this.lastClusterTime = 0;
    this.clusterCooldown = 100;
    
    // Motion state
    this.motionState = "calm";
  }
  
  updateSettings(key, value) {
    this[key] = value;
    appendLog(`[Mapper] ${key} = ${value}`);
  }
  
  update(data) {
    const now = Date.now();
    if (now - this.lastClusterTime < this.clusterCooldown) {
      return;
    }
    
    const { env_mv, d_env, jerk, burst, gate } = data;
    
    // Use RAW envelope from the board for gate decisions
    const envRaw = env_mv;
    
    // Apply sensitivity scaling only for mapping intensity
    const env = envRaw * this.sensitivity;
    const dEnv = d_env * this.sensitivity;
    const j = jerk * this.sensitivity;
    
    // Soft gate: only trigger when raw env passes threshold OR hardware gate == 1
    const gateActive = (envRaw > this.threshold) || (gate === 1);
    if (!gateActive) {
      return;
    }
    
    // Normalize values
    // Assume raw env_mv ~0–20; with sensitivity scaling, env is usually 0–400.
    // Treat env ~40 as "very strong".
    const envNorm = Math.max(0, Math.min(1, env / 40));
    const dEnvNorm = Math.max(0, Math.min(1, Math.abs(dEnv) / 1000));
    const jerkNorm = Math.max(0, Math.min(1, Math.abs(j) / 5000));
    const burstNorm = Math.max(0, Math.min(1, burst / 100));
    
    // Update motion state with hysteresis
    const oldState = this.motionState;
    
    if (this.motionState === "calm") {
      if (envNorm > 0.4 || burstNorm > 0.5) {
        this.motionState = "active";
      }
    } else if (this.motionState === "active") {
      if (envNorm > 0.7 || burstNorm > 0.75) {
        this.motionState = "wild";
      } else if (envNorm < 0.2 && burstNorm < 0.25) {
        this.motionState = "calm";
      }
    } else if (this.motionState === "wild") {
      if (envNorm < 0.5 && burstNorm < 0.6) {
        this.motionState = "active";
      }
    }
    
    if (oldState !== this.motionState) {
      appendLog(`[Mapper] State: ${oldState} → ${this.motionState}`);
    }
    
    // Reintroduce probability-based triggering
    let triggerProb = envNorm; // 0..1 based on movement strength
    triggerProb += burstNorm * 0.2; // burstiness adds some extra chance
    triggerProb = Math.max(0, Math.min(1, triggerProb));
    
    if (Math.random() > triggerProb) {
      return;
    }
    
    // Adjust cluster parameters based on motion state
    let sizeModifier = 0;
    let densityModifier = 0;
    let cooldownModifier = 0;
    
    if (this.motionState === "calm") {
      sizeModifier = -2;
      densityModifier = -20;
      cooldownModifier = 50;
    } else if (this.motionState === "wild") {
      sizeModifier = 2;
      densityModifier = 20;
      cooldownModifier = -30;
    }
    
    // Compute cluster parameters
    const size = Math.round(this.clusterSize + sizeModifier + burstNorm * (this.densitySens / 20));
    const density = this.density + densityModifier + burstNorm * (this.densitySens / 2);
    const velocity = 0.3 + envNorm * (this.velocitySens / 100);
    
    const clampedSize = Math.max(1, Math.min(8, size));
    const clampedDensity = Math.max(0, Math.min(100, density));
    const clampedVelocity = Math.max(0.3, Math.min(1.0, velocity));
    
    // Play cluster
    this.piano.playCluster({
      size: clampedSize,
      register: this.register,
      density: clampedDensity,
      velocity: clampedVelocity
    });
    
    this.lastClusterTime = now;
    this.clusterCooldown = Math.max(30, 50 + (100 - this.rateSens) + cooldownModifier);
    
    // Update RNBO effects based on gestures
    if (effectsChain) {
      effectsChain.updateFromGestures({ envNorm, burstNorm, jerkNorm, motionState: this.motionState });
    }
  }
}

// ============================================================================
// AUDIO ENGINE
// ============================================================================

async function startAudio() {
  if (state.audioStarted) return;
  
  try {
    await Tone.start();
    appendLog('[Audio] Tone.js started');
    
    // 1) Create the piano
    piano = new JustPiano();
    piano.setBaseKey(document.getElementById('baseKeySelect').value);
    
    // 2) Create and initialize the RNBO effects chain
    effectsChain = new RNBOEffectsChain();
    await effectsChain.initialize();
    
    // 3) Disconnect any default destinations and connect piano to RNBO chain
    piano.synth.disconnect();
    effectsChain.connect(piano.synth);
    
    // 4) Create gesture mapper and sync its settings
    gestureMapper = new GestureMapper(piano);
    syncMapperSettings();
    
    state.audioStarted = true;
    
    // Update UI
    document.getElementById('startAudioBtn').disabled = true;
    document.getElementById('startAudioBtn').textContent = 'Audio Running';
    
    appendLog('[Audio] System ready with RNBO effects chain active');
    
    // Start calibration if connected
    if (state.bleConnected) {
      startCalibration();
    }
    
    // Build effects UI
    buildEffectsUI();
    
  } catch (error) {
    appendLog(`[Audio] Error: ${error.message}`);
  }
}

function buildEffectsUI() {
  if (!effectsChain || effectsChain.effects.length === 0) {
    appendLog('[UI] No effects to build UI for');
    return;
  }
  
  // Find or create effects container in the UI
  let effectsPanel = document.querySelector('.effects-panel');
  if (!effectsPanel) {
    // Create effects panel in setup view
    const setupView = document.getElementById('setupView');
    const panels = setupView.querySelector('.panels');
    effectsPanel = document.createElement('div');
    effectsPanel.className = 'panel effects-panel';
    effectsPanel.innerHTML = '<h2>Effects</h2><div class="effects-list"></div>';
    panels.appendChild(effectsPanel);
  }
  
  const effectsList = effectsPanel.querySelector('.effects-list');
  effectsList.innerHTML = '';
  
  effectsChain.effects.forEach((effect, index) => {
    const effectDiv = document.createElement('div');
    effectDiv.className = 'effect-item';
    effectDiv.innerHTML = `
      <div class="effect-header">
        <span class="effect-name">${effect.name}</span>
        <button class="effect-toggle active" data-index="${index}">ON</button>
      </div>
      <div class="effect-control">
        <label>Dry/Wet: <span class="wetdry-value">50</span>%</label>
        <input type="range" class="wetdry-slider" data-index="${index}" min="0" max="100" value="50">
      </div>
    `;
    effectsList.appendChild(effectDiv);
    
    // Wire up toggle
    const toggleBtn = effectDiv.querySelector('.effect-toggle');
    toggleBtn.addEventListener('click', () => {
      const enabled = !effect.enabled;
      effectsChain.setEffectEnabled(index, enabled);
      toggleBtn.textContent = enabled ? 'ON' : 'OFF';
      toggleBtn.classList.toggle('active', enabled);
    });
    
    // Wire up wet/dry slider
    const slider = effectDiv.querySelector('.wetdry-slider');
    const valueDisplay = effectDiv.querySelector('.wetdry-value');
    slider.addEventListener('input', (e) => {
      const value = parseInt(e.target.value);
      valueDisplay.textContent = value;
      effectsChain.setEffectWetDry(index, value);
    });
  });
  
  appendLog(`[UI] Effects UI built for ${effectsChain.effects.length} effects`);
  
  // Also build performance mode UI
  buildPerformanceEffectsUI();
}

function syncMapperSettings() {
  if (!gestureMapper) return;
  
  gestureMapper.updateSettings('clusterSize', parseInt(document.getElementById('clusterSizeSlider').value));
  gestureMapper.updateSettings('register', document.getElementById('registerSelect').value);
  gestureMapper.updateSettings('density', parseInt(document.getElementById('densitySlider').value));
  gestureMapper.updateSettings('sensitivity', parseFloat(document.getElementById('sensitivitySlider').value));
  gestureMapper.updateSettings('threshold', parseInt(document.getElementById('thresholdSlider').value));
  gestureMapper.updateSettings('rateSens', parseInt(document.getElementById('rateSensSlider').value));
  gestureMapper.updateSettings('densitySens', parseInt(document.getElementById('densitySensSlider').value));
  gestureMapper.updateSettings('velocitySens', parseInt(document.getElementById('velocitySensSlider').value));
}

// ============================================================================
// BLE CONNECTION
// ============================================================================

async function connectBLE() {
  try {
    appendLog('[BLE] Requesting device...');
    document.getElementById('statusText').textContent = 'Connecting...';
    
    const device = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: ['6e400001-b5a3-f393-e0a9-e50e24dcca9e']
    });
    
    state.device = device;
    appendLog(`[BLE] Device selected: ${device.name}`);
    document.getElementById('deviceName').textContent = device.name;
    
    device.addEventListener('gattserverdisconnected', onDisconnected);
    
    const server = await device.gatt.connect();
    appendLog('[BLE] Connected to GATT server');
    
    const service = await server.getPrimaryService('6e400001-b5a3-f393-e0a9-e50e24dcca9e');
    const characteristic = await service.getCharacteristic('6e400003-b5a3-f393-e0a9-e50e24dcca9e');
    
    state.characteristic = characteristic;
    await characteristic.startNotifications();
    characteristic.addEventListener('characteristicvaluechanged', handleBLEData);
    
    state.bleConnected = true;
    document.getElementById('statusText').textContent = 'Connected';
    document.getElementById('startAudioBtn').disabled = false;
    
    appendLog('[BLE] Notifications started');
  } catch (error) {
    appendLog(`[BLE] Error: ${error.message}`);
    document.getElementById('statusText').textContent = 'Error';
  }
}

function onDisconnected() {
  appendLog('[BLE] Device disconnected');
  state.bleConnected = false;
  state.device = null;
  state.characteristic = null;
  document.getElementById('statusText').textContent = 'Disconnected';
  document.getElementById('deviceName').textContent = '—';
}

function computeDerivedMetricsFromEnv(data) {
  const ts = data.ts_ms;
  const env = data.env_mv;

  // Compute dt in milliseconds; avoid zero
  let dt = ts - prevTs;
  if (!isFinite(dt) || dt <= 0) dt = 20; // assume ~20ms if unknown

  // Simple derivative: change per sample (units not critical)
  const dEnv = env - prevEnv;
  const jerk = dEnv - prevDEnv;

  // Update history for burst (rough variability measure)
  envHistory.push(env);
  if (envHistory.length > envHistoryMax) envHistory.shift();

  let burst = 0;
  if (envHistory.length > 1) {
    const mean = envHistory.reduce((a, b) => a + b, 0) / envHistory.length;
    const variance = envHistory.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / envHistory.length;
    burst = Math.sqrt(variance);
  }

  // Store back into data object
  data.d_env = dEnv;
  data.jerk = jerk;
  data.burst = burst;

  // zcr can stay 0 for now (no raw AC waveform)
  data.zcr = 0;

  // Update previous values
  prevEnv = env;
  prevDEnv = dEnv;
  prevTs = ts;
}

function handleBLEData(event) {
  const dv = event.target.value;
  const decoder = new TextDecoder();
  const text = decoder.decode(new Uint8Array(dv.buffer));
  
  state.bytesReceived += dv.byteLength;
  document.getElementById('bytesReceived').textContent = state.bytesReceived;
  
  // Update last payload (keep last 64 chars)
  state.lastPayload = text.substring(0, 64);
  // show newlines as \n for readability
  document.getElementById('lastPayload').textContent = state.lastPayload.replace(/\n/g, '\\n');
  
  // Append to buffer
  state.bleBuffer += text;
  
  // Process complete lines (handle \n and \r\n)
  const lines = state.bleBuffer.split(/\r?\n/);
  state.bleBuffer = lines.pop() || ''; // Keep leftover fragment
  
  for (const line of lines) {
    const trimmed = line.trim();
    
    // Skip empty, comments, and headers
    if (!trimmed || trimmed.startsWith('#') || trimmed.includes('ts_ms')) {
      continue;
    }
    
    // Parse CSV
    const parts = trimmed.split(',');
    
    if (parts.length === 7) {
      // Full format: ts_ms,env_mv,d_env,jerk,burst,zcr,gate
      state.latestData = {
        ts_ms: parseInt(parts[0]) || 0,
        env_mv: parseFloat(parts[1]) || 0,
        d_env: parseFloat(parts[2]) || 0,
        jerk: parseFloat(parts[3]) || 0,
        burst: parseFloat(parts[4]) || 0,
        zcr: parseFloat(parts[5]) || 0,
        gate: parseInt(parts[6]) || 0
      };
    } else if (parts.length === 2) {
      // Minimal format: ts_ms,env_mv
      state.latestData = {
        ts_ms: parseInt(parts[0]) || 0,
        env_mv: parseFloat(parts[1]) || 0,
        d_env: 0,
        jerk: 0,
        burst: 0,
        zcr: 0,
        gate: 0  // raw env + threshold now decide gating
      };
      
      // For minimal data, derive extra metrics client-side
      computeDerivedMetricsFromEnv(state.latestData);
    } else {
      appendLog(`[BLE] Invalid line (${parts.length} fields): ${trimmed}`);
      continue;
    }
    
    state.linesParsed++;
    state.recentLines.push(trimmed);
    if (state.recentLines.length > state.maxRecentLines) state.recentLines.shift();
    updateRecentDataArea();
    
    document.getElementById('linesParsed').textContent = state.linesParsed;
    
    // Feed calibration if active
    if (state.calibrating) {
      updateCalibration(state.latestData.env_mv);
    }
    
    // Update monitor
    updateMonitor();
    
    // Update gesture mapper if audio is running
    if (state.audioStarted && gestureMapper && !state.calibrating) {
      gestureMapper.update(state.latestData);
    }
  }
}

// ============================================================================
// CALIBRATION
// ============================================================================

function startCalibration() {
  state.calibrating = true;
  state.calibrationSamples = [];
  
  // Show calibration UI
  const calibDiv = document.createElement('div');
  calibDiv.id = 'calibrationOverlay';
  calibDiv.innerHTML = `
    <div class="calibration-modal">
      <h2>Calibration</h2>
      <p class="calibration-instruction">Move your cloth/device now!</p>
      <p class="calibration-detail">Detecting movement range...</p>
      <div class="calibration-bar-container">
        <div class="calibration-bar" id="calibrationBar"></div>
      </div>
      <p class="calibration-count"><span id="calibrationCount">0</span> / ${state.calibrationMaxSamples} samples</p>
      <button id="skipCalibrationBtn" class="secondary">Skip Calibration</button>
    </div>
  `;
  document.body.appendChild(calibDiv);
  
  document.getElementById('skipCalibrationBtn').addEventListener('click', () => {
    endCalibration(false);
  });
  
  // Auto-end calibration after 10 seconds if not completed
  const calibrationTimeout = setTimeout(() => {
    if (state.calibrating) {
      appendLog('[Calibration] Auto-completing after timeout');
      endCalibration(state.calibrationSamples.length > 10);
    }
  }, 10000);
  
  // Store timeout ID so we can clear it if calibration completes normally
  state.calibrationTimeout = calibrationTimeout;
  
  appendLog('[Calibration] Started - move device now!');
}

function updateCalibration(env_mv) {
  if (!state.calibrating) return;
  
  state.calibrationSamples.push(env_mv);
  
  const count = state.calibrationSamples.length;
  document.getElementById('calibrationCount').textContent = count;
  
  // Update bar with current reading
  const barPercent = Math.min(100, (env_mv / 50) * 100);
  document.getElementById('calibrationBar').style.width = barPercent + '%';
  
  if (count >= state.calibrationMaxSamples) {
    endCalibration(true);
  }
}

function endCalibration(apply) {
  state.calibrating = false;
  
  // Clear timeout if it exists
  if (state.calibrationTimeout) {
    clearTimeout(state.calibrationTimeout);
    state.calibrationTimeout = null;
  }
  
  if (apply && state.calibrationSamples.length > 10) {
    // Calculate statistics
    const sorted = [...state.calibrationSamples].sort((a, b) => a - b);
    const p95 = sorted[Math.floor(sorted.length * 0.95)];
    const max = sorted[sorted.length - 1];
    const mean = state.calibrationSamples.reduce((a, b) => a + b, 0) / state.calibrationSamples.length;
    
    appendLog(`[Calibration] Stats - Mean: ${mean.toFixed(2)}, P95: ${p95.toFixed(2)}, Max: ${max.toFixed(2)}`);
    
    // Set threshold to mean + 20% of range
    const range = max - mean;
    const newThreshold = Math.max(3, mean + range * 0.2);
    
    // Set sensitivity based on max observed
    // If max is very low (< 10), boost sensitivity
    let newSensitivity = 1.0;
    if (max < 10) {
      newSensitivity = 40.0 / max; // Scale so that max becomes ~40
    } else if (max < 20) {
      newSensitivity = 2.0;
    } else {
      newSensitivity = 1.0;
    }
    
    // Apply to UI and mapper
    document.getElementById('thresholdSlider').value = Math.round(newThreshold);
    document.getElementById('thresholdValue').textContent = Math.round(newThreshold);
    
    document.getElementById('sensitivitySlider').value = newSensitivity.toFixed(1);
    document.getElementById('sensitivityValue').textContent = newSensitivity.toFixed(1);
    
    if (gestureMapper) {
      gestureMapper.updateSettings('threshold', Math.round(newThreshold));
      gestureMapper.updateSettings('sensitivity', newSensitivity);
    }
    
    appendLog(`[Calibration] Applied - Threshold: ${newThreshold.toFixed(1)}, Sensitivity: ${newSensitivity.toFixed(1)}`);
  } else {
    appendLog('[Calibration] Skipped or insufficient data');
  }
  
  // Remove UI
  const overlay = document.getElementById('calibrationOverlay');
  if (overlay) overlay.remove();
}

// ============================================================================
// TEST DATA MODE
// ============================================================================

function toggleTestMode() {
  state.testMode = !state.testMode;
  const btn = document.getElementById('testModeBtn');
  const triggerBtn = document.getElementById('triggerClusterBtn');
  const connectBtn = document.getElementById('connectBtn');
  
  if (state.testMode) {
    btn.classList.add('active');
    triggerBtn.disabled = !state.audioStarted;
    connectBtn.disabled = true;
    document.getElementById('statusText').textContent = 'Test Data Mode';
    appendLog('[Test] Mode enabled');
  } else {
    btn.classList.remove('active');
    triggerBtn.disabled = true;
    connectBtn.disabled = false;
    document.getElementById('statusText').textContent = state.bleConnected ? 'Connected' : 'Disconnected';
    appendLog('[Test] Mode disabled');
  }
}

function triggerTestCluster() {
  // Generate fake data
  const fakeData = {
    ts_ms: Date.now(),
    env_mv: 500 + Math.random() * 2000,
    d_env: -1500 + Math.random() * 3000,
    jerk: -4000 + Math.random() * 8000,
    burst: Math.random() * 80,
    zcr: Math.random() * 20,
    gate: 1
  };
  
  const csv = `${fakeData.ts_ms},${fakeData.env_mv.toFixed(2)},${fakeData.d_env.toFixed(2)},${fakeData.jerk.toFixed(2)},${fakeData.burst.toFixed(2)},${fakeData.zcr.toFixed(2)},${fakeData.gate}`;
  state.recentLines.push(csv);
  if (state.recentLines.length > state.maxRecentLines) state.recentLines.shift();
  updateRecentDataArea();
  
  state.latestData = fakeData;
  updateMonitor();
  
  if (gestureMapper) {
    gestureMapper.update(fakeData);
  }
  
  // Reset gate after delay
  setTimeout(() => {
    state.latestData.gate = 0;
    updateMonitor();
  }, 200);
}

// ============================================================================
// MONITOR UI
// ============================================================================

function updateMonitor() {
  const data = state.latestData;
  
  // Update numeric displays
  document.getElementById('monitorEnv').textContent = Math.round(data.env_mv);
  document.getElementById('monitorDEnv').textContent = Math.round(data.d_env);
  document.getElementById('monitorJerk').textContent = Math.round(data.jerk);
  document.getElementById('monitorBurst').textContent = Math.round(data.burst);
  document.getElementById('monitorZcr').textContent = Math.round(data.zcr);
  document.getElementById('monitorGate').textContent = data.gate;
  
  // Update env bar
  const envPercent = Math.max(0, Math.min(100, (data.env_mv / 3000) * 100));
  document.getElementById('envBar').style.width = envPercent + '%';
  document.getElementById('perfEnvBar').style.width = envPercent + '%';
  
  // Update burst bar
  const burstPercent = Math.max(0, Math.min(100, data.burst));
  document.getElementById('burstBar').style.width = burstPercent + '%';
  
  // Update gate lamp
  const threshold = gestureMapper ? gestureMapper.threshold : 5;
  const gateActive = (data.env_mv > threshold) || (data.gate === 1);
  
  document.getElementById('gateLamp').classList.toggle('active', gateActive);
  document.getElementById('perfGateLamp').classList.toggle('active', gateActive);
}

function updateRecentDataArea() {
  const area = document.getElementById('recentDataArea');
  if (area) area.value = state.recentLines.slice(-100).join('\n');
}

// ============================================================================
// PERFORMANCE MODE DRAG & DROP
// ============================================================================

let perfActiveEffects = []; // Array of effect indices currently in the chain

function buildPerformanceEffectsUI() {
  if (!effectsChain || effectsChain.effects.length === 0) {
    appendLog('[Perf UI] No effects available');
    return;
  }

  const availableContainer = document.getElementById('perfAvailableEffects');
  availableContainer.innerHTML = '';

  effectsChain.effects.forEach((effect, index) => {
    const card = document.createElement('div');
    card.className = 'perf-effect-card';
    card.dataset.index = index;
    card.draggable = true;
    card.innerHTML = `<div class="perf-effect-name">${effect.name}</div>`;

    card.addEventListener('dragstart', handleDragStart);
    card.addEventListener('dragend', handleDragEnd);

    availableContainer.appendChild(card);
  });

  // Setup drop zone
  const dropZone = document.getElementById('perfActiveChain');
  dropZone.addEventListener('dragover', handleDragOver);
  dropZone.addEventListener('dragleave', handleDragLeave);
  dropZone.addEventListener('drop', handleDrop);

  appendLog('[Perf UI] Effects drag & drop ready');
}

function handleDragStart(e) {
  const card = e.target.closest('.perf-effect-card');
  if (card.classList.contains('in-chain')) {
    e.preventDefault();
    return;
  }

  card.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'copy';
  e.dataTransfer.setData('text/plain', card.dataset.index);
}

function handleDragEnd(e) {
  const card = e.target.closest('.perf-effect-card');
  card.classList.remove('dragging');
}

function handleDragOver(e) {
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
  const dropZone = document.getElementById('perfActiveChain');
  dropZone.classList.add('drag-over');
}

function handleDragLeave(e) {
  const dropZone = document.getElementById('perfActiveChain');
  if (e.target === dropZone) {
    dropZone.classList.remove('drag-over');
  }
}

function handleDrop(e) {
  e.preventDefault();
  const dropZone = document.getElementById('perfActiveChain');
  dropZone.classList.remove('drag-over');

  const effectIndex = parseInt(e.dataTransfer.getData('text/plain'));
  addEffectToChain(effectIndex);
}

function addEffectToChain(index) {
  if (perfActiveEffects.includes(index)) {
    return; // Already in chain
  }

  perfActiveEffects.push(index);
  effectsChain.setEffectEnabled(index, true);

  // Update available effects UI
  const card = document.querySelector(`.perf-effect-card[data-index="${index}"]`);
  if (card) {
    card.classList.add('in-chain');
  }

  renderActiveChain();
  appendLog(`[Perf] Added ${effectsChain.effects[index].name} to chain`);
}

function removeEffectFromChain(index) {
  const idx = perfActiveEffects.indexOf(index);
  if (idx > -1) {
    perfActiveEffects.splice(idx, 1);
  }

  effectsChain.setEffectEnabled(index, false);

  // Update available effects UI
  const card = document.querySelector(`.perf-effect-card[data-index="${index}"]`);
  if (card) {
    card.classList.remove('in-chain');
  }

  renderActiveChain();
  appendLog(`[Perf] Removed ${effectsChain.effects[index].name} from chain`);
}

function renderActiveChain() {
  const container = document.getElementById('perfActiveChain');
  
  if (perfActiveEffects.length === 0) {
    container.innerHTML = '<p class="perf-chain-hint">Drag effects here to activate</p>';
    document.getElementById('perfPresetName').textContent = 'Dry Piano';
    return;
  }

  container.innerHTML = '';
  
  perfActiveEffects.forEach(index => {
    const effect = effectsChain.effects[index];
    
    const effectDiv = document.createElement('div');
    effectDiv.className = 'perf-chain-effect';
    effectDiv.innerHTML = `
      <div class="perf-chain-effect-name">${effect.name}</div>
      <div class="perf-chain-effect-controls">
        <button class="perf-chain-effect-toggle ${effect.enabled ? '' : 'off'}" data-index="${index}">
          ${effect.enabled ? 'ON' : 'OFF'}
        </button>
        <div class="perf-chain-effect-wetdry">
          <label>Mix</label>
          <input type="range" min="0" max="100" value="50" data-index="${index}">
        </div>
        <button class="perf-chain-effect-remove" data-index="${index}">×</button>
      </div>
    `;
    
    container.appendChild(effectDiv);

    // Wire up toggle
    const toggleBtn = effectDiv.querySelector('.perf-chain-effect-toggle');
    toggleBtn.addEventListener('click', () => {
      const enabled = !effect.enabled;
      effectsChain.setEffectEnabled(index, enabled);
      toggleBtn.textContent = enabled ? 'ON' : 'OFF';
      toggleBtn.classList.toggle('off', !enabled);
    });

    // Wire up wet/dry slider
    const slider = effectDiv.querySelector('input[type="range"]');
    slider.addEventListener('input', (e) => {
      const value = parseInt(e.target.value);
      effectsChain.setEffectWetDry(index, value);
    });

    // Wire up remove button
    const removeBtn = effectDiv.querySelector('.perf-chain-effect-remove');
    removeBtn.addEventListener('click', () => {
      removeEffectFromChain(index);
    });
  });

  // Update preset name
  if (perfActiveEffects.length === 1) {
    document.getElementById('perfPresetName').textContent = effectsChain.effects[perfActiveEffects[0]].name;
  } else {
    document.getElementById('perfPresetName').textContent = `${perfActiveEffects.length} Effects`;
  }
}

// ============================================================================
// MODE SWITCHING
// ============================================================================

function switchMode(mode) {
  state.currentMode = mode;
  
  const setupView = document.getElementById('setupView');
  const perfView = document.getElementById('perfView');
  const setupBtn = document.getElementById('setupModeBtn');
  const perfBtn = document.getElementById('perfModeBtn');
  
  if (mode === 'setup') {
    setupView.classList.add('active');
    perfView.classList.remove('active');
    setupBtn.classList.add('active');
    perfBtn.classList.remove('active');
  } else {
    setupView.classList.remove('active');
    perfView.classList.add('active');
    setupBtn.classList.remove('active');
    perfBtn.classList.add('active');
    
    // Sync status to performance view
    document.getElementById('perfStatusText').textContent = 
      document.getElementById('statusText').textContent;
    
    // Always rebuild performance effects UI when switching to performance mode
    if (effectsChain && effectsChain.effects.length > 0) {
      buildPerformanceEffectsUI();
    } else {
      // Show placeholder if effects not loaded yet
      const availableContainer = document.getElementById('perfAvailableEffects');
      availableContainer.innerHTML = '<p style="color: #555; font-size: 0.9rem;">Start audio to load effects</p>';
    }
  }
}

// ============================================================================
// LOGGING
// ============================================================================

function appendLog(msg) {
  const logArea = document.getElementById('logArea');
  const timestamp = new Date().toLocaleTimeString();
  logArea.value += `[${timestamp}] ${msg}\n`;
  logArea.scrollTop = logArea.scrollHeight;
}

// ============================================================================
// INITIALIZATION
// ============================================================================

function init() {
  // Mode buttons
  document.getElementById('setupModeBtn').addEventListener('click', () => switchMode('setup'));
  document.getElementById('perfModeBtn').addEventListener('click', () => switchMode('performance'));
  
  // Connection buttons
  document.getElementById('connectBtn').addEventListener('click', connectBLE);
  document.getElementById('startAudioBtn').addEventListener('click', startAudio);
  
  // Test mode
  document.getElementById('testModeBtn').addEventListener('click', toggleTestMode);
  document.getElementById('triggerClusterBtn').addEventListener('click', triggerTestCluster);
  
  // FX Test button
  document.getElementById('fxTestBtn').addEventListener('click', () => {
    if (piano && state.audioStarted) {
      const testFreqs = [261.63, 329.63, 392.00]; // C, E, G
      testFreqs.forEach((freq, i) => {
        setTimeout(() => {
          piano.synth.triggerAttackRelease(freq, '8n', undefined, 0.6);
        }, i * 150);
      });
      appendLog('[FX] Test tone triggered');
    }
  });
  
  // Reset World button
  document.getElementById('resetWorldBtn').addEventListener('click', () => {
    if (!state.audioStarted || !piano || !gestureMapper) {
      appendLog('[World] Start audio first');
      return;
    }
    
    // Random base key
    const keys = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
    const randomKey = keys[Math.floor(Math.random() * keys.length)];
    piano.setBaseKey(randomKey);
    document.getElementById('baseKeySelect').value = randomKey;
    
    // Random cluster size (3-7)
    const randomClusterSize = 3 + Math.floor(Math.random() * 5);
    document.getElementById('clusterSizeSlider').value = randomClusterSize;
    document.getElementById('clusterSizeValue').textContent = randomClusterSize;
    gestureMapper.updateSettings('clusterSize', randomClusterSize);
    
    // Random density (30-80)
    const randomDensity = 30 + Math.floor(Math.random() * 51);
    document.getElementById('densitySlider').value = randomDensity;
    document.getElementById('densityValue').textContent = randomDensity;
    gestureMapper.updateSettings('density', randomDensity);
    
    // Random rate sensitivity (50-90)
    const randomRate = 50 + Math.floor(Math.random() * 41);
    document.getElementById('rateSensSlider').value = randomRate;
    document.getElementById('rateSensValue').textContent = randomRate;
    gestureMapper.updateSettings('rateSens', randomRate);
    
    // Random velocity sensitivity (60-100)
    const randomVelocity = 60 + Math.floor(Math.random() * 41);
    document.getElementById('velocitySensSlider').value = randomVelocity;
    document.getElementById('velocitySensValue').textContent = randomVelocity;
    gestureMapper.updateSettings('velocitySens', randomVelocity);
    
    // Random FX scene
    const scenes = ['calm', 'active', 'wild'];
    const randomScene = scenes[Math.floor(Math.random() * scenes.length)];
    
    if (effectsChain) {
      // Create fake gesture data for the scene
      let fakeEnvNorm = 0.3;
      if (randomScene === 'active') fakeEnvNorm = 0.6;
      if (randomScene === 'wild') fakeEnvNorm = 0.9;
      
      effectsChain.updateFromGestures({
        envNorm: fakeEnvNorm,
        burstNorm: 0.5,
        jerkNorm: 0.5,
        motionState: randomScene
      });
    }
    
    appendLog(`[World] Reset: key=${randomKey}, clusterSize=${randomClusterSize}, density=${randomDensity}, scene=${randomScene}`);
  });
  
  // Base key selector
  document.getElementById('baseKeySelect').addEventListener('change', (e) => {
    if (piano) {
      piano.setBaseKey(e.target.value);
    }
  });
  
  // Sliders with value display and mapper sync
  const sliders = [
    { id: 'clusterSizeSlider', valueId: 'clusterSizeValue', mapperKey: 'clusterSize', parse: parseInt },
    { id: 'densitySlider', valueId: 'densityValue', mapperKey: 'density', parse: parseInt },
    { id: 'sensitivitySlider', valueId: 'sensitivityValue', mapperKey: 'sensitivity', parse: parseFloat },
    { id: 'thresholdSlider', valueId: 'thresholdValue', mapperKey: 'threshold', parse: parseInt },
    { id: 'rateSensSlider', valueId: 'rateSensValue', mapperKey: 'rateSens', parse: parseInt },
    { id: 'densitySensSlider', valueId: 'densitySensValue', mapperKey: 'densitySens', parse: parseInt },
    { id: 'velocitySensSlider', valueId: 'velocitySensValue', mapperKey: 'velocitySens', parse: parseInt }
  ];
  
  sliders.forEach(({ id, valueId, mapperKey, parse }) => {
    const slider = document.getElementById(id);
    const valueDisplay = document.getElementById(valueId);
    
    slider.addEventListener('input', (e) => {
      const value = parse(e.target.value);
      valueDisplay.textContent = value;
      
      if (gestureMapper) {
        gestureMapper.updateSettings(mapperKey, value);
      }
    });
  });
  
  // Register selector
  document.getElementById('registerSelect').addEventListener('change', (e) => {
    if (gestureMapper) {
      gestureMapper.updateSettings('register', e.target.value);
    }
  });
  
  // Enable trigger button when audio starts
  const observer = setInterval(() => {
    if (state.audioStarted && state.testMode) {
      document.getElementById('triggerClusterBtn').disabled = false;
    }
    if (state.audioStarted) {
      document.getElementById('fxTestBtn').disabled = false;
    }
  }, 100);
  
  document.getElementById('copyDataBtn').addEventListener('click', async () => {
    const text = state.recentLines.join('\n');
    try { await navigator.clipboard.writeText(text); appendLog('[Data] Copied recent data to clipboard'); }
    catch (e) { appendLog(`[Data] Copy failed: ${e.message}`); }
  });
  
  appendLog('[App] Galina initialized');
  appendLog('[App] Ready to connect');
}

// Start app
init();