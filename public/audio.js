/*
 * Kadi audio: every sound is synthesised with the Web Audio API (no audio files needed).
 *   KadiAudio.music("lobby" | "game" | null)   background theme
 *   KadiAudio.sfx("attack", { big, count })    one sound effect
 *   KadiAudio.toggleMusic() / toggleSfx()      on/off switches (remembered between visits)
 * Browsers only allow sound after the first tap or click, so everything starts quietly on that first gesture.
 */
(function () {
    "use strict";

    var KEY_MUSIC = "kadi.music";
    var KEY_SFX = "kadi.sfx";

    function load(key) {
        try { return localStorage.getItem(key) !== "0"; } catch (e) { return true; }
    }
    function save(key, value) {
        try { localStorage.setItem(key, value ? "1" : "0"); } catch (e) { /* private mode: ignore */ }
    }

    var ctx = null, master = null, musicBus = null, sfxBus = null;
    var voiceMusicGain = null, voiceSfxGain = null, noiseBuffer = null;
    var voiceMode = false;
    var musicOn = load(KEY_MUSIC);
    var sfxOn = load(KEY_SFX);
    var wantedTrack = null;
    var current = null;
    var listeners = [];

    function mtof(midi) { return 440 * Math.pow(2, (midi - 69) / 12); }
    function changed() { listeners.forEach(function (fn) { fn(state()); }); }
    function state() { return { music: musicOn, sfx: sfxOn }; }

    // ---------- engine setup ----------

    function build(context) {
        ctx = context;

        var compressor = ctx.createDynamicsCompressor();
        compressor.threshold.value = -16;
        compressor.knee.value = 20;
        compressor.ratio.value = 6;
        compressor.attack.value = 0.004;
        compressor.release.value = 0.2;

        master = ctx.createGain();
        master.gain.value = 0.9;
        musicBus = ctx.createGain();
        musicBus.gain.value = 0.32;

        sfxBus = ctx.createGain();
        sfxBus.gain.value = 0.95;

        voiceMusicGain = ctx.createGain();
        voiceMusicGain.gain.value = voiceMode ? 0.35 : 1;

        voiceSfxGain = ctx.createGain();
        voiceSfxGain.gain.value = voiceMode ? 0.45 : 1;

        musicBus.connect(voiceMusicGain);
        voiceMusicGain.connect(master);

        sfxBus.connect(voiceSfxGain);
        voiceSfxGain.connect(master);
        master.connect(compressor);
        compressor.connect(ctx.destination);

        var length = Math.floor(ctx.sampleRate * 1.5);
        noiseBuffer = ctx.createBuffer(1, length, ctx.sampleRate);
        var data = noiseBuffer.getChannelData(0);
        for (var i = 0; i < length; i++) { data[i] = Math.random() * 2 - 1; }
    }

    function unlock() {
        if (!ctx) {
            var Ctor = window.AudioContext || window.webkitAudioContext;
            if (!Ctor) { return; }
            build(new Ctor());
        }
        if (ctx.state === "suspended") { ctx.resume(); }
        if (wantedTrack && musicOn && !current) { startTrack(wantedTrack); }
    }

    // ---------- building blocks ----------

    // One note: o = { freq, type, t, dur, gain, attack, release, slide, filter, bus }
    function tone(o) {
        var t = o.t;
        var attack = o.attack === undefined ? 0.005 : o.attack;
        var release = o.release === undefined ? 0.08 : o.release;
        var peak = o.gain === undefined ? 0.2 : o.gain;
        var dur = Math.max(o.dur, attack);

        var osc = ctx.createOscillator();
        osc.type = o.type || "sine";
        osc.frequency.setValueAtTime(o.freq, t);
        if (o.slide) { osc.frequency.exponentialRampToValueAtTime(Math.max(1, o.slide), t + dur); }

        var env = ctx.createGain();
        env.gain.setValueAtTime(0.0001, t);
        env.gain.linearRampToValueAtTime(peak, t + attack);
        env.gain.setValueAtTime(peak, t + dur);
        env.gain.exponentialRampToValueAtTime(0.0001, t + dur + release);

        var node = osc;
        if (o.filter) {
            var f = ctx.createBiquadFilter();
            f.type = o.filter.type || "lowpass";
            f.frequency.value = o.filter.freq;
            if (o.filter.q) { f.Q.value = o.filter.q; }
            osc.connect(f);
            node = f;
        }
        node.connect(env);
        env.connect(o.bus || sfxBus);
        osc.start(t);
        osc.stop(t + dur + release + 0.03);
    }

    // A burst of noise: o = { t, dur, gain, filter: {type, freq, to, q}, bus }
    function noise(o) {
        var t = o.t;
        var src = ctx.createBufferSource();
        src.buffer = noiseBuffer;

        var f = ctx.createBiquadFilter();
        f.type = (o.filter && o.filter.type) || "bandpass";
        f.frequency.setValueAtTime((o.filter && o.filter.freq) || 1000, t);
        if (o.filter && o.filter.to) { f.frequency.exponentialRampToValueAtTime(o.filter.to, t + o.dur); }
        f.Q.value = (o.filter && o.filter.q) || 1;

        var env = ctx.createGain();
        var peak = o.gain === undefined ? 0.2 : o.gain;
        env.gain.setValueAtTime(0.0001, t);
        env.gain.linearRampToValueAtTime(peak, t + Math.min(0.01, o.dur / 2));
        env.gain.exponentialRampToValueAtTime(0.0001, t + o.dur);

        src.connect(f);
        f.connect(env);
        env.connect(o.bus || sfxBus);
        src.start(t, Math.random() * 0.8);
        src.stop(t + o.dur + 0.02);
    }

    function swish(t, gain, from, to, dur) {
        noise({ t: t, dur: dur || 0.16, gain: gain, filter: { type: "bandpass", freq: from || 400, to: to || 1800, q: 1.2 } });
    }

    function thump(t, freq, dur, gain) {
        tone({ t: t, freq: freq, slide: freq * 0.45, dur: dur, gain: gain, release: 0.12 });
    }

    // ---------- sound effects ----------

    var SFX = {
        click: function (t) { tone({ t: t, freq: 620, dur: 0.02, gain: 0.05 }); },
        select: function (t) { tone({ t: t, freq: 900, type: "triangle", dur: 0.03, gain: 0.12 }); },

        play: function (t) {
            noise({ t: t, dur: 0.05, gain: 0.3, filter: { type: "highpass", freq: 1800 } });
            thump(t, 150, 0.06, 0.28);
        },
        pick: function (t) {
            swish(t, 0.26, 350, 1900, 0.17);
            tone({ t: t + 0.14, freq: 520, dur: 0.05, gain: 0.08 });
        },
        pickAttack: function (t, o) {
            var n = Math.min(Math.max(o.count || 2, 1), 7);
            for (var i = 0; i < n; i++) { swish(t + i * 0.085, 0.2, 350 + i * 40, 1900, 0.14); }
            thump(t + n * 0.085, 80, 0.2, 0.3);
        },
        attack: function (t, o) {
            var big = o.big ? 1.35 : 1;
            tone({ t: t, freq: 560, slide: 140, type: "sawtooth", dur: 0.28, gain: 0.2 * big, filter: { type: "lowpass", freq: 1800 } });
            noise({ t: t, dur: 0.16, gain: 0.3 * big, filter: { type: "lowpass", freq: 900 } });
            thump(t, 110, 0.2, 0.34 * big);
        },
        attacked: function (t, o) {
            var big = o.big ? 1.3 : 1;
            tone({ t: t, freq: 760, slide: 90, type: "sawtooth", dur: 0.42, gain: 0.26 * big, filter: { type: "lowpass", freq: 2200 } });
            noise({ t: t, dur: 0.3, gain: 0.45 * big, filter: { type: "lowpass", freq: 1200 } });
            thump(t, 70, 0.5, 0.55 * big);
            thump(t + 0.17, 60, 0.35, 0.4 * big);
        },
        stack: function (t) {
            tone({ t: t, freq: 330, slide: 470, type: "square", dur: 0.09, gain: 0.1, filter: { type: "lowpass", freq: 1600 } });
            noise({ t: t, dur: 0.06, gain: 0.18, filter: { type: "lowpass", freq: 1000 } });
            thump(t, 100, 0.12, 0.3);
        },
        cancel: function (t) {
            tone({ t: t, freq: 400, slide: 1600, type: "triangle", dur: 0.14, gain: 0.12 });
            tone({ t: t + 0.12, freq: 1320, dur: 0.35, release: 0.5, gain: 0.2 });
            tone({ t: t + 0.12, freq: 1980, dur: 0.3, release: 0.45, gain: 0.09 });
        },
        kickback: function (t) {
            swish(t, 0.28, 3000, 300, 0.3);
            tone({ t: t, freq: 700, slide: 200, dur: 0.25, gain: 0.18 });
            thump(t + 0.2, 90, 0.2, 0.35);
        },
        kick: function (t) {
            swish(t, 0.25, 400, 2600, 0.26);
            tone({ t: t, freq: 300, slide: 900, type: "triangle", dur: 0.24, gain: 0.15 });
        },
        jump: function (t) {
            tone({ t: t, freq: 260, slide: 720, type: "square", dur: 0.14, gain: 0.11, filter: { type: "lowpass", freq: 2200 } });
            tone({ t: t + 0.12, freq: 1040, dur: 0.08, gain: 0.1 });
        },
        question: function (t) {
            tone({ t: t, freq: 659, type: "triangle", dur: 0.12, gain: 0.2 });
            tone({ t: t + 0.13, freq: 988, type: "triangle", dur: 0.22, gain: 0.2, release: 0.2 });
        },
        questionDrop: function (t) {
            tone({ t: t, freq: 523, slide: 392, type: "triangle", dur: 0.3, gain: 0.18, release: 0.15 });
        },
        ace: function (t) {
            [1047, 1319, 1568, 2093].forEach(function (f, i) {
                tone({ t: t + i * 0.07, freq: f, dur: 0.12, gain: 0.14, release: 0.18 });
            });
        },
        wrong: function (t) {
            tone({ t: t, freq: 150, type: "square", dur: 0.38, gain: 0.15, filter: { type: "lowpass", freq: 900 } });
            tone({ t: t, freq: 158, type: "square", dur: 0.38, gain: 0.15, filter: { type: "lowpass", freq: 900 } });
            noise({ t: t, dur: 0.12, gain: 0.12, filter: { type: "lowpass", freq: 500 } });
        },
        niko: function (t) {
            [261.6, 329.6, 392].forEach(function (f, i) {
                tone({ t: t + i * 0.09, freq: f, type: "sawtooth", dur: 0.18, gain: 0.1, filter: { type: "lowpass", freq: 2200 } });
            });
            [261.6, 329.6, 392, 523.3].forEach(function (f) {
                tone({ t: t + 0.3, freq: f, type: "sawtooth", dur: 0.45, gain: 0.08, release: 0.3, filter: { type: "lowpass", freq: 2400 } });
            });
        },
        doubleDemand: function (t) {
            [0, 0.45, 0.9].forEach(function (d) { thump(t + d, 95, 0.35, 0.5); });
            tone({ t: t, freq: 150, slide: 900, type: "sawtooth", dur: 1.2, gain: 0.1, filter: { type: "lowpass", freq: 1500 } });
            noise({ t: t + 1.25, dur: 0.5, gain: 0.22, filter: { type: "highpass", freq: 5000 } });
        },
        tension: function (t) {
            tone({ t: t, freq: 110, slide: 165, dur: 0.7, gain: 0.18, release: 0.2 });
            thump(t, 70, 0.1, 0.4);
            thump(t + 0.3, 70, 0.1, 0.4);
        },
        demandMet: function (t) {
            [392, 370, 349, 330].forEach(function (f, i) {
                tone({ t: t + i * 0.26, freq: f, slide: i === 3 ? 262 : null, type: "sawtooth", dur: i === 3 ? 0.7 : 0.24, gain: 0.1, filter: { type: "lowpass", freq: 800 } });
            });
        },
        counter: function (t) {
            tone({ t: t, freq: 1200, dur: 0.08, gain: 0.15 });
            tone({ t: t + 0.1, freq: 1500, dur: 0.12, gain: 0.15 });
            tone({ t: t + 0.05, freq: 500, slide: 1400, type: "triangle", dur: 0.2, gain: 0.08 });
        },
        oppose: function (t) {
            SFX.cancel(t, {});
            thump(t, 70, 0.3, 0.5);
        },
        roundWin: function (t) {
            [523, 659, 784, 1047].forEach(function (f, i) {
                tone({ t: t + i * 0.1, freq: f, type: "triangle", dur: 0.22, gain: 0.2, release: 0.25 });
            });
            [523, 659, 784].forEach(function (f) { tone({ t: t + 0.42, freq: f, type: "triangle", dur: 0.4, gain: 0.1, release: 0.4 }); });
        },
        roundOther: function (t) {
            tone({ t: t, freq: 784, dur: 0.3, gain: 0.1, release: 0.3 });
            tone({ t: t + 0.12, freq: 1047, dur: 0.3, gain: 0.08, release: 0.3 });
        },
        out: function (t) {
            [330, 262, 196].forEach(function (f, i) {
                tone({ t: t + i * 0.17, freq: f, dur: 0.16, gain: 0.2, release: 0.15 });
            });
            thump(t + 0.5, 60, 0.4, 0.5);
        },
        win: function (t) {
            var notes = [[0, 523], [0.14, 659], [0.28, 784], [0.42, 1047], [0.7, 784], [0.84, 1047], [1.0, 1319]];
            notes.forEach(function (n, i) {
                var last = i === notes.length - 1;
                tone({ t: t + n[0], freq: n[1], type: "sawtooth", dur: last ? 0.8 : 0.16, gain: 0.09, release: last ? 0.7 : 0.12, filter: { type: "lowpass", freq: 3000 } });
                tone({ t: t + n[0], freq: n[1] / 2, type: "triangle", dur: last ? 0.8 : 0.16, gain: 0.12, release: last ? 0.7 : 0.12 });
            });
            [523, 659, 784, 1047].forEach(function (f) { tone({ t: t + 1.0, freq: f, type: "triangle", dur: 1.0, gain: 0.08, release: 0.8 }); });
            noise({ t: t + 1.0, dur: 0.6, gain: 0.12, filter: { type: "highpass", freq: 6000 } });
        },
        lose: function (t) {
            [440, 349, 294, 220].forEach(function (f, i) {
                tone({ t: t + i * 0.28, freq: f, type: "triangle", dur: i === 3 ? 0.7 : 0.26, gain: 0.18, release: 0.3 });
            });
        },
        turn: function (t) {
            tone({ t: t, freq: 660, slide: 880, dur: 0.09, gain: 0.1 });
            tone({ t: t + 0.09, freq: 1320, dur: 0.06, gain: 0.05 });
        },
        shuffle: function (t) {
            for (var i = 0; i < 11; i++) {
                noise({ t: t + i * 0.035, dur: 0.03, gain: 0.13, filter: { type: "bandpass", freq: 2500, q: 1.5 } });
            }
        },
        start: function (t) {
            tone({ t: t, freq: 120, slide: 600, type: "sawtooth", dur: 0.6, gain: 0.1, filter: { type: "lowpass", freq: 1500 } });
            [261.6, 392, 523.3].forEach(function (f) {
                tone({ t: t + 0.6, freq: f, type: "sawtooth", dur: 0.35, gain: 0.09, release: 0.3, filter: { type: "lowpass", freq: 2200 } });
            });
            noise({ t: t + 0.6, dur: 0.4, gain: 0.14, filter: { type: "highpass", freq: 5000 } });
        },
        join: function (t) {
            tone({ t: t, freq: 523, dur: 0.1, gain: 0.15 });
            tone({ t: t + 0.1, freq: 784, dur: 0.14, gain: 0.15 });
        },
        leave: function (t) {
            tone({ t: t, freq: 784, dur: 0.1, gain: 0.12 });
            tone({ t: t + 0.1, freq: 523, dur: 0.14, gain: 0.12 });
        }
    };

    function sfx(name, opts) {
        if (!sfxOn || !ctx || !SFX[name]) { return; }
        if (ctx.state === "suspended") { ctx.resume(); }
        try { SFX[name](ctx.currentTime + 0.02, opts || {}); } catch (e) { /* never let a sound break the game */ }
    }

    // ---------- theme songs ----------

    // Each track is played one 16th-note step at a time: step(stepNumber, startTime, secondsPerStep, outputGain)
    var TRACKS = {
        // Calm and warm for the menu and lobby: A minor, slow arpeggios over soft pads.
        lobby: {
            bpm: 82, steps: 64,
            step: function (s, t, spb, out) {
                var bar = Math.floor(s / 16) % 4;
                var p = s % 16;
                var roots = [45, 41, 48, 43];
                var chords = [[57, 60, 64], [53, 57, 60], [55, 60, 64], [55, 59, 62]];
                var chord = chords[bar];

                if (p === 0) {
                    chord.forEach(function (m) {
                        tone({ t: t, freq: mtof(m), type: "triangle", dur: spb * 15, attack: 0.7, release: 0.9, gain: 0.05, bus: out });
                    });
                }
                if (p === 0 || p === 8) {
                    tone({ t: t, freq: mtof(roots[bar]), dur: spb * 6, attack: 0.02, release: 0.3, gain: 0.2, bus: out });
                }
                if (p % 2 === 0) {
                    var idx = [0, 1, 2, 1][(p / 2) % 4];
                    tone({ t: t, freq: mtof(chord[idx] + 12), type: "triangle", dur: spb * 1.5, release: 0.3, gain: 0.07, bus: out });
                }
                var melody = [
                    [[0, 76, 4], [6, 74, 2], [10, 72, 4]],
                    [[0, 69, 3], [4, 72, 3], [8, 76, 6]],
                    [[0, 79, 4], [6, 76, 2], [10, 74, 4]],
                    [[0, 74, 3], [4, 72, 3], [8, 69, 7]]
                ][bar];
                melody.forEach(function (n) {
                    if (n[0] === p) { tone({ t: t, freq: mtof(n[1]), dur: spb * n[2], attack: 0.03, release: 0.5, gain: 0.06, bus: out }); }
                });
            }
        },

        // Tenser and more driving for the game: D minor, pulsing bass, light drums and a plucked hook.
        game: {
            bpm: 104, steps: 64,
            step: function (s, t, spb, out) {
                var bar = Math.floor(s / 16) % 4;
                var p = s % 16;
                var roots = [38, 34, 43, 45];
                var chords = [[62, 65, 69], [58, 62, 65], [58, 62, 67], [57, 61, 64]];

                if (p === 0 || p === 8 || (bar === 3 && p === 14)) {
                    tone({ t: t, freq: 120, slide: 48, dur: 0.12, gain: 0.5, release: 0.1, bus: out });
                }
                if (p === 4 || p === 12) {
                    noise({ t: t, dur: 0.1, gain: 0.14, filter: { type: "bandpass", freq: 1800, q: 0.8 }, bus: out });
                }
                if (p % 2 === 0) {
                    noise({ t: t, dur: 0.03, gain: 0.045, filter: { type: "highpass", freq: 7000 }, bus: out });
                    var root = roots[bar] + (p % 8 === 6 ? 12 : 0);
                    tone({ t: t, freq: mtof(root), type: "sawtooth", dur: spb * 1.6, gain: 0.12, release: 0.05, filter: { type: "lowpass", freq: 520 }, bus: out });
                }
                if (p === 3 || p === 7 || p === 11) {
                    chords[bar].forEach(function (m) {
                        tone({ t: t, freq: mtof(m), type: "square", dur: spb * 1.2, gain: 0.03, release: 0.06, filter: { type: "lowpass", freq: 1400 }, bus: out });
                    });
                }
                var hook = [
                    [[0, 74, 2], [3, 77, 2], [6, 79, 2], [10, 77, 3]],
                    [[0, 77, 2], [3, 74, 2], [6, 72, 2], [10, 74, 3]],
                    [[0, 79, 2], [3, 77, 2], [6, 74, 2], [10, 70, 3]],
                    [[0, 81, 2], [3, 79, 2], [6, 77, 2], [10, 73, 4]]
                ][bar];
                hook.forEach(function (n) {
                    if (n[0] === p) { tone({ t: t, freq: mtof(n[1]), type: "triangle", dur: spb * n[2], attack: 0.004, release: 0.25, gain: 0.09, bus: out }); }
                });
            }
        }
    };

    function pump(cur) {
        var track = TRACKS[cur.name];
        while (cur.next < ctx.currentTime + 0.3) {
            track.step(cur.stepNo % track.steps, cur.next, cur.spb, cur.out);
            cur.stepNo++;
            cur.next += cur.spb;
        }
    }

    function startTrack(name) {
        wantedTrack = name;
        stopTrack(0.6);
        if (!ctx || !musicOn || !TRACKS[name]) { return; }
        var out = ctx.createGain();
        out.gain.setValueAtTime(0.0001, ctx.currentTime);
        out.gain.linearRampToValueAtTime(1, ctx.currentTime + 1.2);
        out.connect(musicBus);
        var cur = { name: name, out: out, stepNo: 0, next: ctx.currentTime + 0.08, spb: 60 / TRACKS[name].bpm / 4, timer: null };
        cur.timer = setInterval(function () { pump(cur); }, 70);
        pump(cur);
        current = cur;
    }

    function stopTrack(fade) {
        if (!current) { return; }
        var old = current;
        current = null;
        clearInterval(old.timer);
        try {
            old.out.gain.cancelScheduledValues(ctx.currentTime);
            old.out.gain.setValueAtTime(old.out.gain.value, ctx.currentTime);
            old.out.gain.linearRampToValueAtTime(0.0001, ctx.currentTime + fade);
        } catch (e) { /* already stopped */ }
        setTimeout(function () { try { old.out.disconnect(); } catch (e) { /* ignore */ } }, fade * 1000 + 1500);
    }

    // Lower the music for a moment (used for the winner / loser jingles).
    function duck(ms) {
        if (!ctx || !musicBus) { return; }
        var now = ctx.currentTime;
        musicBus.gain.cancelScheduledValues(now);
        musicBus.gain.setValueAtTime(musicBus.gain.value, now);
        musicBus.gain.linearRampToValueAtTime(0.08, now + 0.2);
        musicBus.gain.linearRampToValueAtTime(0.32, now + ms / 1000);
    }

    // Adjust background audio while voice chat is active.
    function setVoiceMode(enabled) {
         voiceMode = !!enabled;

         if (!ctx || !voiceMusicGain || !voiceSfxGain) {
             return;
         }

        var now = ctx.currentTime;

        voiceMusicGain.gain.cancelScheduledValues(now);
        voiceMusicGain.gain.setTargetAtTime(
             voiceMode ? 0.35 : 1,
             now,
             0.15
        );

        voiceSfxGain.gain.cancelScheduledValues(now);
        voiceSfxGain.gain.setTargetAtTime(
             voiceMode ? 0.45 : 1,
             now,
             0.15
        );
    }

    // ---------- public API ----------

    function music(name) {
        if (!name) { wantedTrack = null; stopTrack(0.5); return; }
        if (current && current.name === name) { wantedTrack = name; return; }
        wantedTrack = name;
        if (ctx) { startTrack(name); }
    }

    function toggleMusic() {
        musicOn = !musicOn;
        save(KEY_MUSIC, musicOn);
        if (!musicOn) { stopTrack(0.3); } else if (wantedTrack && ctx) { startTrack(wantedTrack); }
        changed();
        return musicOn;
    }

    function toggleSfx() {
        sfxOn = !sfxOn;
        save(KEY_SFX, sfxOn);
        changed();
        if (sfxOn) { sfx("select"); }
        return sfxOn;
    }

    ["pointerdown", "keydown", "touchstart"].forEach(function (name) {
        window.addEventListener(name, unlock, { passive: true });
    });

    // Don't keep playing when the tab is hidden.
    document.addEventListener("visibilitychange", function () {
        if (!ctx) { return; }
        if (document.hidden) { ctx.suspend(); } else { ctx.resume(); }
    });

    window.KadiAudio = {
        music: music,
        sfx: sfx,
        duck: duck,
        setVoiceMode: setVoiceMode,
        toggleMusic: toggleMusic,
        toggleSfx: toggleSfx,
        state: state,
        onChange: function (fn) { listeners.push(fn); fn(state()); },
        unlock: unlock,
        // used by the automated tests: render a sound or a theme into an offline buffer
        _test: {
            names: function () { return Object.keys(SFX); },
            tracks: function () { return Object.keys(TRACKS); },
            renderSfx: function (name, seconds, opts) {
                var c = new OfflineAudioContext(1, Math.ceil(44100 * seconds), 44100);
                build(c);
                sfxOn = true;
                SFX[name](0.02, opts || {});
                return c.startRendering();
            },
            renderTrack: function (name, bars) {
                var c = new OfflineAudioContext(1, Math.ceil(44100 * (60 / TRACKS[name].bpm / 4) * 16 * bars + 44100), 44100);
                build(c);
                var spb = 60 / TRACKS[name].bpm / 4;
                var out = c.createGain();
                out.connect(musicBus);
                for (var s = 0; s < 16 * bars; s++) { TRACKS[name].step(s % TRACKS[name].steps, s * spb, spb, out); }
                return c.startRendering();
            }
        }
    };
})();
