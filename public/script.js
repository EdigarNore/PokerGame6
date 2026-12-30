
// ===============================
// SERVER CONNECTION
// ===============================

// The connection repairs itself: it keeps retrying (with short waits) instead of giving up.
const socket = io({
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 500,
    reconnectionDelayMax: 3000,
    timeout: 20000
});

let activeRoom = null;
let myUsername = "";


// ===============================
// HTML ELEMENTS
// ===============================


// Starting card voting elements
const startingCardVote = document.getElementById("starting-card-vote");
const cardVoteStatus = document.getElementById("card-vote-status");
const cardVoteButtons = document.querySelectorAll(".card-vote-btn");

const createRoomBtn = document.getElementById("create-room-btn");
const openJoinBtn = document.getElementById("open-join-btn");

const createModal = document.getElementById("create-modal");
const joinModal = document.getElementById("join-modal");

const generatedRoomCode = document.getElementById("generated-room-code");

const copyRoomCodeBtn = document.getElementById("copy-room-code");

const createUsername = document.getElementById("create-username");
const joinUsername = document.getElementById("join-username");

const joinRoomCode = document.getElementById("join-room-code");
const roomCapacity = document.getElementById("room-capacity");

const enterLobbyBtn = document.getElementById("enter-lobby-btn");
const joinRoomBtn = document.getElementById("join-room-btn");

const createRoomMessage = document.getElementById("create-room-message");
const joinRoomMessage = document.getElementById("join-room-message");

const lobbyScreen = document.getElementById("lobby-screen");
const roomMenu = document.querySelector(".room-menu");

const lobbyRoomCode = document.getElementById("lobby-room-code");
const lobbyPlayerCount = document.getElementById("lobby-player-count");
const lobbyPlayersList = document.getElementById("lobby-players-list");
const lobbyStatusMessage = document.getElementById("lobby-status-message");

const lobbyCopyCodeBtn = document.getElementById("lobby-copy-code");
const leaveLobbyBtn = document.getElementById("leave-lobby-btn");

// GAME SCREEN ELEMENTS

const gameScreen = document.getElementById("game-screen");

// ===============================
// VOICE CHAT ELEMENTS
// ===============================

const voiceMicButton = document.getElementById("voice-mic-btn");
const voiceMicButtons = Array.from(document.querySelectorAll(".voice-toggle-btn"));

// Set the look of every microphone button at once (the lobby has one, the game screen has one).
function setMicButtons(look) {
    voiceMicButtons.forEach(function(button) {
        if (look.active !== undefined) { button.classList.toggle("active", look.active); }
        if (look.muted !== undefined) { button.classList.toggle("muted", look.muted); }
        if (look.pressed !== undefined) { button.setAttribute("aria-pressed", String(look.pressed)); }
        if (look.title) { button.title = look.title; button.setAttribute("aria-label", look.title); }
    });
}

// Remember whether the player last had their microphone ON, so a new room does not silently mute them again.
function loadMicPreference() {
    try { return localStorage.getItem("kadi.micOn") === "1"; } catch (e) { return false; }
}
function saveMicPreference(on) {
    try { localStorage.setItem("kadi.micOn", on ? "1" : "0"); } catch (e) { /* ignore */ }
}

// Voice connection state
let localVoiceStream = null;
let voiceJoined = false;
let voiceRejoinAfterReconnect = false;
let voiceMuted = false;


// Stores connections to other players
const voicePeers = new Map();

// Stores audio elements for other players
const voiceAudioElements = new Map();

// Tracks which opponents are currently speaking
const voiceSpeakingPeers = new Map();

// Stores speech analysers for remote players
const voiceAnalysers = new Map();

// Stores usernames for remote voice connections
const voicePeerUsernames = new Map();


// ===============================
// WEBRTC VOICE CONNECTION ENGINE
// ===============================

const voiceConfiguration = {
    iceServers: [
        {
            urls: "stun:stun.l.google.com:19302"
        }
    ]
};

const pendingVoiceCandidates = new Map();

// Per connection: who started it, how many times it was retried, and a timer for "taking too long".
const voicePeerRoles = new Map();
let voiceRelayAvailable = false;
const voiceBlockedAudio = new Set();
const voicePeerSeq = new Map();      // peer id -> the number it got when it joined voice (the later joiner starts the connection)
const voicePeerDiag = new Map();     // peer id -> what this connection has found out (for the Voice check)
let myVoiceId = null;
let myVoiceSeq = 0;
let voiceRelayError = "";
let voiceReconcileTimer = null;
let voiceReconcileFirst = null;


function updateVoiceStatus(message, connected) {
    // while in voice chat the button always also says whether the microphone is on or muted
    const suffix = voiceJoined ? (voiceMuted ? " (you are muted)" : " (microphone on)") : "";
    setMicButtons({ title: message + suffix });
}

// Apply the current mute choice everywhere: the microphone, the buttons, and everyone else's screen.
function applyMicState(announce) {

    if (localVoiceStream) {
        localVoiceStream.getAudioTracks().forEach(function(track) { track.enabled = !voiceMuted; });
    }

    setMicButtons({ active: !voiceMuted, muted: voiceMuted, pressed: !voiceMuted });
    setMicButtons({ title: voiceMuted ? "You are muted. Tap to talk" : "Microphone on. Tap to mute" });

    if (voiceJoined) { socket.emit("voice:state", { muted: voiceMuted }); }

    if (announce) { showToast(voiceMuted ? "Microphone muted" : "Microphone on. Your friends can hear you"); }
}
// UPDATE OPPONENT SPEAKING INDICATOR

function updateSpeakingIndicator(peerId, speaking) {

    const opponent = opponentsArea.querySelector(
        `.opponent-player[data-player-id="${peerId}"]`
    );

    if (!opponent) {
        return;
    }

    opponent.classList.toggle("speaking", speaking);

}

// DETECT WHEN AN OPPONENT IS SPEAKING

function monitorVoiceActivity(peerId, stream) {

    const audioContext = new AudioContext();

    const source = audioContext.createMediaStreamSource(stream);
    const analyser = audioContext.createAnalyser();

    analyser.fftSize = 512;

    source.connect(analyser);

    const data = new Uint8Array(analyser.fftSize);

    const voiceState = {
        context: audioContext,
        analyser: analyser,
        source: source,
        data: data,
        animationFrame: null
    };

    voiceAnalysers.set(peerId, voiceState);

    function checkVoiceActivity() {

        if (!voiceAnalysers.has(peerId)) {
            return;
        }

        analyser.getByteTimeDomainData(data);

        let sum = 0;

        for (let i = 0; i < data.length; i++) {

            const normalized = (data[i] - 128) / 128;

            sum += normalized * normalized;

        }

        const volume = Math.sqrt(sum / data.length);

        const speaking = volume > 0.035;

        voiceSpeakingPeers.set(peerId, speaking);
        updateSpeakingIndicator(peerId, speaking);

        voiceState.animationFrame = requestAnimationFrame(checkVoiceActivity);

    }

    checkVoiceActivity();

}

// CREATE CONNECTION TO ANOTHER PLAYER

function createVoicePeer(peerId, username, shouldOffer) {
    if (username) {
        voicePeerUsernames.set(peerId, username);
    }

    if (voicePeers.has(peerId)) {
        return voicePeers.get(peerId);
    }

    const peer = new RTCPeerConnection(voiceConfiguration);

    console.log("VOICE: Creating peer connection:", {
         peerId: peerId,
         shouldOffer: shouldOffer,
         hasLocalStream: !!localVoiceStream,
         tracks: localVoiceStream
            ? localVoiceStream.getAudioTracks().length
            : 0
    });

    voicePeers.set(peerId, peer);
    collectVoiceDiagnostics(peerId, peer);

    // Send our microphone audio
    if (localVoiceStream) {

        localVoiceStream.getTracks().forEach(function(track) {

            peer.addTrack(track, localVoiceStream);

        });

    }

   // Receive the other player's audio
peer.ontrack = function(event) {

    console.log("VOICE: Incoming audio from:", peerId);

    const remoteTrack = event.track;

    console.log("VOICE: Track details:", {
        kind: remoteTrack.kind,
        enabled: remoteTrack.enabled,
        muted: remoteTrack.muted,
        readyState: remoteTrack.readyState
    });

    let audio = voiceAudioElements.get(peerId);

    if (!audio) {

        audio = document.createElement("audio");

        audio.autoplay = true;
        audio.playsInline = true;

        document.body.appendChild(audio);

        voiceAudioElements.set(peerId, audio);

    }

    audio.srcObject = event.streams[0];
    audio.volume = 1;
    audio.muted = false;

    monitorVoiceActivity(peerId, event.streams[0]);

    audio.play()
        .then(function() {
            voiceBlockedAudio.delete(peerId);
        })
        .catch(function(error) {
            console.warn("VOICE: Playback blocked for:", peerId, error);
            voiceBlockedAudio.add(peerId);
            showToast("Tap anywhere on the screen to hear voice chat");
        });

    remoteTrack.onmute = function() {
        console.warn("VOICE: Remote track muted:", peerId);
    };

    remoteTrack.onunmute = function() {
        console.log("VOICE: Remote track unmuted:", peerId);
    };

    remoteTrack.onended = function() {
        console.warn("VOICE: Remote track ended:", peerId);
    };

};
    // Exchange network connection candidates
    peer.onicecandidate = function(event) {

        if (event.candidate) {

            socket.emit("voice:ice-candidate", {
                targetId: peerId,
                candidate: event.candidate.toJSON()
            });

        }

    };

    voicePeerRoles.set(peerId, { offerer: !!shouldOffer, restarts: 0, timer: null, warned: false });

    // Warn (once) if the connection is still not working after a while
    const role = voicePeerRoles.get(peerId);
    role.timer = setTimeout(function() { warnVoiceConnection(peerId, peer); }, 15000);

    peer.onconnectionstatechange = function() {
        handleVoiceConnectionState(peerId, peer);
    };

    // Only the player who joined most recently initiates an offer
    if (shouldOffer) {
        sendVoiceOffer(peerId, peer, false);
    }

    return peer;

}


// WHAT EACH CONNECTION HAS FOUND OUT (shown in the Voice check)
function collectVoiceDiagnostics(peerId, peer) {

    const diag = {
        candidates: { host: 0, srflx: 0, prflx: 0, relay: 0 },
        errors: [],
        problems: [],
        gatheringDone: false,
        createdAt: Date.now()
    };

    voicePeerDiag.set(peerId, diag);

    peer.addEventListener("icecandidate", function(event) {

        if (!event.candidate) {
            diag.gatheringDone = true;
            return;
        }

        const match = / typ (host|srflx|prflx|relay)/.exec(event.candidate.candidate || "");

        if (match) { diag.candidates[match[1]]++; }
    });

    peer.addEventListener("icecandidateerror", function(event) {

        let host = "";
        try { host = new URL(String(event.url || "").replace(/^(stun|turns?):/, "https://")).hostname; } catch (e) { /* ignore */ }

        diag.errors.push({ code: event.errorCode, text: event.errorText || "", host: host });
        if (diag.errors.length > 12) { diag.errors.shift(); }
    });
}

function noteVoiceProblem(peerId, text) {
    const diag = voicePeerDiag.get(peerId);
    console.warn("VOICE problem with", peerId, "-", text);
    if (diag) { diag.problems.push(text); if (diag.problems.length > 6) { diag.problems.shift(); } }
}

// SEND A WEBRTC OFFER (also used to restart a connection that dropped)
function sendVoiceOffer(peerId, peer, iceRestart) {

    const role = voicePeerRoles.get(peerId);
    if (role) { role.makingOffer = true; }

    return peer.createOffer({ iceRestart: !!iceRestart })
        .then(function(offer) {
            return peer.setLocalDescription(offer);
        })
        .then(function() {
            socket.emit("voice:offer", {
                targetId: peerId,
                description: peer.localDescription.toJSON()
            });
        })
                .catch(function(error) {
            noteVoiceProblem(peerId, "could not send an offer: " + error.message);
        })
        .then(function() {
            const current = voicePeerRoles.get(peerId);
            if (current) { current.makingOffer = false; }
        });
}

function voiceNameOf(peerId) {
    return voicePeerUsernames.get(peerId) || "a player";
}

// A connection that stays broken: say so, in plain words
function warnVoiceConnection(peerId, peer) {

    const role = voicePeerRoles.get(peerId);

    if (!role || voicePeers.get(peerId) !== peer || peer.connectionState === "connected" || role.warned) { return; }

    role.warned = true;

    showToast("Voice with " + voiceNameOf(peerId) + " is not connecting. One of your networks may be blocking voice chat");
}

// Connection state changes: heal short drops, retry failed links, never give up silently
function handleVoiceConnectionState(peerId, peer) {

    const role = voicePeerRoles.get(peerId);

    if (!role || voicePeers.get(peerId) !== peer) { return; }

    const state = peer.connectionState;

    if (state === "connected") {
        clearTimeout(role.timer);
        role.restarts = 0;
        role.warned = false;
        updateVoiceStatus("Voice chat connected", true);
        return;
    }

    if (state !== "disconnected" && state !== "failed") { return; }

    clearTimeout(role.timer);

    // A short drop often heals by itself; a failure is retried straight away.
    // The player who started the connection is the one who restarts it.
    role.timer = setTimeout(function() {

        if (voicePeers.get(peerId) !== peer || peer.connectionState === "connected") { return; }

        if (role.offerer && role.restarts < 4) {
            role.restarts++;
            sendVoiceOffer(peerId, peer, true);
            role.timer = setTimeout(function() { warnVoiceConnection(peerId, peer); }, 15000);
        } else {
            warnVoiceConnection(peerId, peer);
        }

    }, state === "failed" ? 300 : 4000);
}

// CLOSE ONE PLAYER CONNECTION

function closeVoicePeer(peerId) {

    const role = voicePeerRoles.get(peerId);

    if (role) {
        clearTimeout(role.timer);
        voicePeerRoles.delete(peerId);
    }

    voiceBlockedAudio.delete(peerId);


    const peer = voicePeers.get(peerId);

    if (peer) {

        peer.close();

        voicePeers.delete(peerId);

    }

    const audio = voiceAudioElements.get(peerId);

    if (audio) {

        audio.srcObject = null;
        audio.remove();

        voiceAudioElements.delete(peerId);

    }
        // Stop speech detection and release audio resources
    const voiceAnalyser = voiceAnalysers.get(peerId);

    if (voiceAnalyser) {
        if (voiceAnalyser.animationFrame) {
               cancelAnimationFrame(voiceAnalyser.animationFrame);
        }
        voiceAnalyser.source.disconnect();
        voiceAnalyser.analyser.disconnect();
        voiceAnalyser.context.close();

        voiceAnalysers.delete(peerId);
    }

    voiceSpeakingPeers.delete(peerId);
    voicePeerUsernames.delete(peerId);

    pendingVoiceCandidates.delete(peerId);

}


// CLOSE ALL VOICE CONNECTIONS

function closeAllVoicePeers() {

    [...voicePeers.keys()].forEach(function(peerId) {

        closeVoicePeer(peerId);

    });

}


// RECEIVE A WEBRTC OFFER

socket.on("voice:offer", async function(data) {

    if (!voiceJoined || !data || !data.senderId) return;

    const peer = createVoicePeer(data.senderId, "", false);
    const role = voicePeerRoles.get(data.senderId) || {};

    // Two players sent an offer at the same moment: the player with the larger id gives way, the other one waits.
    const clash = peer.signalingState !== "stable" || role.makingOffer;
    const polite = !!myVoiceId && myVoiceId > data.senderId;

    if (clash && !polite) { return; }

    try {

        if (clash) { await peer.setLocalDescription({ type: "rollback" }); }

        await peer.setRemoteDescription(data.description);
        const answer = await peer.createAnswer();
        await peer.setLocalDescription(answer);

        socket.emit("voice:answer", {
            targetId: data.senderId,
            description: peer.localDescription.toJSON()
        });

        const candidates = pendingVoiceCandidates.get(data.senderId) || [];

        for (const candidate of candidates) {
            await peer.addIceCandidate(candidate);
        }

        pendingVoiceCandidates.delete(data.senderId);

    } catch (error) {
        noteVoiceProblem(data.senderId, "could not answer: " + error.message);
        setTimeout(function() { hardResetVoicePeer(data.senderId); }, 800);
    }
});

socket.on("voice:answer", async function(data) {

    if (!data || !data.senderId) return;

    const peer = voicePeers.get(data.senderId);

    // an answer that nobody is waiting for (late, or from before a restart) is ignored
    if (!peer || peer.signalingState !== "have-local-offer") return;

    try {

        await peer.setRemoteDescription(data.description);

        const candidates = pendingVoiceCandidates.get(data.senderId) || [];

        for (const candidate of candidates) {
            await peer.addIceCandidate(candidate);
        }

        pendingVoiceCandidates.delete(data.senderId);

    } catch (error) {
        noteVoiceProblem(data.senderId, "could not use their answer: " + error.message);
        setTimeout(function() { hardResetVoicePeer(data.senderId); }, 800);
    }
});

socket.on("voice:ice-candidate", async function(data) {

    if (!voiceJoined || !data.senderId) return;

    const peer = voicePeers.get(data.senderId);

    if (!peer || !peer.remoteDescription) {

        const candidates =
            pendingVoiceCandidates.get(data.senderId) || [];

        candidates.push(data.candidate);

        pendingVoiceCandidates.set(data.senderId, candidates);

        return;

    }

    try {

        await peer.addIceCandidate(data.candidate);

    } catch (error) {

        noteVoiceProblem(data.senderId, "a network candidate was rejected: " + error.message);

    }

});


// ANOTHER PLAYER LEAVES VOICE CHAT

socket.on("voice:peer-left", function(data) {

    closeVoicePeer(data.id);

    if (voiceJoined) {

        updateVoiceStatus("Voice participant left", true);

    }

});


// ===============================
// MICROPHONE AND VOICE CONTROLS
// ===============================


// JOIN VOICE CHAT

async function loadVoiceConfiguration() {

    try {
        const response = await fetch("/api/ice", { cache: "no-store" });
        const config = await response.json();
        if (Array.isArray(config.iceServers) && config.iceServers.length) {
            voiceConfiguration.iceServers = config.iceServers;
        }
        voiceRelayAvailable = !!config.relay;
        voiceRelayError = config.relayError || "";
    } catch (error) {
        console.warn("Could not load voice settings, using the default:", error);
    }

    // For testing: localStorage.setItem("kadi.forceRelay", "1") makes every voice link go through the relay
    let forceRelay = false;
    try { forceRelay = localStorage.getItem("kadi.forceRelay") === "1"; } catch (e) { /* ignore */ }

    voiceConfiguration.iceTransportPolicy = forceRelay ? "relay" : "all";
    voiceConfiguration.iceCandidatePoolSize = 2;
}

async function joinVoiceChat(options) {
    options = options || {};

    if (voiceJoined) return;

    if (!activeRoom) {

        updateVoiceStatus("Join a game room first", false);
        return;

    }

    if (!navigator.mediaDevices ||
        !navigator.mediaDevices.getUserMedia) {

        updateVoiceStatus(
            "Microphone requires HTTPS or localhost",
            false
        );

        return;

    }

    try {

        updateVoiceStatus("Requesting microphone permission...", false);

        const reuse = options.reuseStream && localVoiceStream && localVoiceStream.active;

        if (!reuse) {

            // Ask the player for microphone permission
            localVoiceStream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true
                },
                video: false
            });

            // Start the way the player last left it (muted the very first time)
            voiceMuted = !loadMicPreference();

            localVoiceStream.getAudioTracks().forEach(function(track) {
                track.enabled = !voiceMuted;
            });
        }

        // Connection settings from the server (it may include a TURN relay for networks that block direct voice)
        await loadVoiceConfiguration();

        // Join the room's voice channel
        socket.emit("voice:join", function(response) {

            if (!response || !response.success) {

                localVoiceStream.getTracks().forEach(function(track) {
                    track.stop();
                });

                localVoiceStream = null;

                updateVoiceStatus(
                    response?.message || "Could not join voice chat",
                    false
                );

                return;

            }

            voiceJoined = true;
            myVoiceId = response.self || null;
            myVoiceSeq = response.seq || 0;
            if (window.KadiAudio) {
               KadiAudio.setVoiceMode(true);
            }
            
            applyMicState(false);
            startMutedNudge();
            startVoiceReconcile();

            if (voiceMuted && !reuse) {
                showToast("Your microphone is off. Tap the mic button to talk");
            }

            updateVoiceStatus("Connecting to room...", false);

            // Connect to players already in voice chat
            response.peers.forEach(function(player) {
                voicePeerSeq.set(player.id, player.seq);

                createVoicePeer(
                    player.id,
                    player.username,
                    true
                );

            });

            if (response.peers.length === 0) {

                updateVoiceStatus("Voice chat ready — waiting for players", true);

            }

        });

    } catch (error) {

        console.error("Microphone error:", error);

        if (localVoiceStream) {

            localVoiceStream.getTracks().forEach(function(track) {
                track.stop();
            });

            localVoiceStream = null;

        }

        updateVoiceStatus(
            error.name === "NotAllowedError"
                ? "Microphone permission denied"
                : "Could not access microphone",
            false
        );

    }

}


// LEAVE VOICE CHAT

function leaveVoiceChat() {

    if (!voiceJoined && !localVoiceStream) return;

    socket.emit("voice:leave");

    voiceJoined = false;

    if (window.KadiAudio) {
        KadiAudio.setVoiceMode(false);
    }

    closeAllVoicePeers();

    if (localVoiceStream) {

        localVoiceStream.getTracks().forEach(function(track) {
            track.stop();
        });

        localVoiceStream = null;

    }

    stopMutedNudge();
    stopVoiceReconcile();
    myVoiceId = null;
    voicePeerSeq.clear();
    setMicButtons({ active: false, muted: false, pressed: false, title: "Join voice chat" });

updateVoiceStatus("Voice chat disconnected", false);

}





// BUTTON EVENTS

function onMicButtonClick() {

    // First click joins voice chat
    if (!voiceJoined) {
        joinVoiceChat();
        return;
    }

    // Later clicks mute or unmute, and the choice is remembered for the next room
    voiceMuted = !voiceMuted;
    saveMicPreference(!voiceMuted);
    applyMicState(true);
}

voiceMicButtons.forEach(function(button) { button.addEventListener("click", onMicButtonClick); });




// EXISTING VOICE PLAYER JOINS

socket.on("voice:peer-joined", function(data) {

    if (!voiceJoined || !data.id) return;

    // The new participant initiates the connection.
    // We wait for their WebRTC offer.
    voicePeerSeq.set(data.id, data.seq);
    closeVoicePeer(data.id);
    createVoicePeer(data.id, data.username, false);

});


// HANDLE SERVER DISCONNECTION (voice part): the microphone is kept so voice can reconnect by itself
socket.on("disconnect", function() {

    voiceRejoinAfterReconnect = voiceJoined || voiceRejoinAfterReconnect;

        stopVoiceReconcile();
    closeAllVoicePeers();
    voiceJoined = false;

    if (window.KadiAudio) {
        KadiAudio.setVoiceMode(false);
    }

    if (!loadSession() && localVoiceStream) {
        // not in a room: nothing to come back to, so release the microphone
        localVoiceStream.getTracks().forEach(function(track) { track.stop(); });
        localVoiceStream = null;
        voiceRejoinAfterReconnect = false;
    }

    updateVoiceStatus(voiceRejoinAfterReconnect ? "Reconnecting voice..." : "Server disconnected", false);
});

const currentTrendDisplay = document.getElementById("current-trend");
const playedCardsDisplay = document.getElementById("played-cards-display");
const previousPlayedCard = document.getElementById("previous-played-card");
const topPlayedCard = document.getElementById("top-played-card");
const playerHand = document.getElementById("player-hand");

let selectedCards = [];
let multiSelectMode = false;
const yourCardCount = document.getElementById("your-card-count");

const opponentsArea = document.getElementById("opponents-area");
const turnIndicator = document.getElementById("turn-indicator");
const gameActivity = document.getElementById("game-activity");
const playCardButton = document.getElementById("play-card-btn");

const pickCardButton = document.getElementById("pick-card-btn");
const multiSelectButton = document.getElementById("multi-select-btn");
const drawPileElement = document.querySelector(".draw-pile");
const discardCountDisplay = document.getElementById("discard-count");

let lastDrawPileCount = null;

const nikoKadiButton = document.getElementById("niko-kadi-btn");
const leaveGameButton = document.getElementById("leave-game-btn");
const actionModal = document.getElementById("action-modal");
const actionModalContent = document.getElementById("action-modal-content");

const SUIT_SYMBOLS = { Hearts: "♥", Spades: "♠", Diamonds: "♦", Flowers: "♣" };
const RANK_ORDER = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
let myHand = [];
let latestGame = null;
let turnNotificationTimer;
let iAmOut = false;
const roundNumberDisplay = document.getElementById("round-number");

// ===============================
// OPEN AND CLOSE WINDOWS
// ===============================

function openModal(modal) {
    modal.classList.add("active");
}

function closeModal(modal) {
    modal.classList.remove("active");
}


// ===============================
// DISPLAY LOBBY
// ===============================

function showLobby() {

    roomMenu.style.display = "none";

    lobbyScreen.classList.add("active");

    closeModal(createModal);
    closeModal(joinModal);

    updateLobby();
}

function showGame() {

    KadiAudio.music("game");

    lobbyScreen.classList.remove("active");

    document.body.classList.add("in-game");
    gameScreen.classList.add("active");

}


// ===============================
// UPDATE LOBBY
// ===============================
function updateLobby() {

    if (activeRoom === null) {
        return;
    }

    lobbyRoomCode.textContent = activeRoom.code;

    lobbyPlayerCount.textContent =
        activeRoom.players.length + "/" + activeRoom.capacity;

    lobbyPlayersList.innerHTML = "";

    for (let i = 0; i < activeRoom.capacity; i++) {

        const player = activeRoom.players[i];

        const playerElement = document.createElement("div");
        playerElement.className = "lobby-player";

        const avatar = document.createElement("div");
        avatar.className = "lobby-player-avatar";

        const name = document.createElement("span");
        name.className = "lobby-player-name";

        if (player) {

            avatar.textContent =
                player.username.charAt(0).toUpperCase();

            name.textContent = player.username + (player.inVoice ? (player.voiceMuted ? " \uD83D\uDD07" : " \uD83C\uDFA4") : "") + (isOffline(player.username) ? " (reconnecting...)" : "");

        } else {

            playerElement.classList.add("waiting");

            avatar.textContent = "?";
            name.textContent = "Waiting for player...";

        }

        playerElement.appendChild(avatar);
        playerElement.appendChild(name);

        lobbyPlayersList.appendChild(playerElement);

    }


    // STARTING-CARD VOTING (every player in a full room)

    if (activeRoom.players.length === activeRoom.capacity) {

        startingCardVote.style.display = "block";

        const players = activeRoom.players;

        const myPlayer = players.find(function(player) {
            return player.username === myUsername;
        });

        const myVote = myPlayer ? myPlayer.startingCardVote : null;

        // Highlight your selected vote
        cardVoteButtons.forEach(function(button) {

            const selected =
                Number(button.dataset.cards) === myVote;

            button.classList.toggle("selected", selected);

        });

        const votes = players.map(function(player) {
            return player.startingCardVote;
        });
        if (votes.every(function(v) { return v && v === votes[0]; })) {

            cardVoteStatus.textContent =
                "Everyone agreed on " + votes[0] + " cards. Starting...";

        } else {

            const playerMessages = players.map(function(player) {

               const playerName =
                    player.username === myUsername ? "You" : player.username;

                const choice = player.startingCardVote
                    ? player.startingCardVote + " cards"
                    : "Not chosen yet";

                return playerName + ": " + choice;

            });

            cardVoteStatus.textContent =
                playerMessages.join(" | ") + " — Waiting for agreement.";

        }
       
    } else {

        startingCardVote.style.display = "none";

    }


    // GENERAL LOBBY STATUS

    if (activeRoom.players.length === activeRoom.capacity) {

        lobbyStatusMessage.textContent =
            "All players have joined!";

    } else {

        lobbyStatusMessage.textContent =
            "Waiting for players to join...";

    }

}


// ===============================
// RECEIVE LIVE ROOM UPDATES
// ===============================

function cardIsRed(card) {
    return card.suit === "Hearts" || card.suit === "Diamonds" || card.color === "Red";
}

function cardCorner(card) {
    return card.rank === "JOKER" ? "JOKER" : card.rank + " " + SUIT_SYMBOLS[card.suit];
}

function toggleSelect(id) {
    KadiAudio.sfx("select");
    const index = selectedCards.indexOf(id);
    if (multiSelectMode) {
        if (index !== -1) { selectedCards.splice(index, 1); } else { selectedCards.push(id); }
    } else {
        selectedCards = (index !== -1 && selectedCards.length === 1) ? [] : [id];
    }
    refreshSelection();
}

function refreshSelection() {
    playerHand.querySelectorAll(".playing-card").forEach(function(element) {
        const index = selectedCards.indexOf(element.dataset.id);
        element.classList.toggle("selected", index !== -1);
        element.querySelector(".selection-number").textContent = index === -1 ? "" : String(index + 1);
    });
    arrangePlayerHand();
}

function clearSelection() {
    selectedCards = [];
    multiSelectMode = false;
    multiSelectButton.classList.remove("active");
    refreshSelection();
}

function renderPlayerHand(hand) {

    playerHand.innerHTML = "";

    // Forget selections for cards that left the hand
    selectedCards = selectedCards.filter(function(id) {
        return hand.some(function(card) { return card.id === id; });
    });

    hand.forEach(function(card) {

        const cardElement = document.createElement("div");
        cardElement.className = "playing-card " + (cardIsRed(card) ? "red-card" : "black-card");
        cardElement.dataset.id = card.id;

        const selectionNumber = document.createElement("span");
        selectionNumber.className = "selection-number";
        cardElement.appendChild(selectionNumber);

        const symbol = card.rank === "JOKER" ? "★" : SUIT_SYMBOLS[card.suit];

        const topCorner = document.createElement("span");
        topCorner.className = "card-corner top-corner";
        topCorner.textContent = cardCorner(card);

        const centerSymbol = document.createElement("span");
        centerSymbol.className = "card-symbol";
        centerSymbol.textContent = symbol;

        const bottomCorner = document.createElement("span");
        bottomCorner.className = "card-corner bottom-corner";
        bottomCorner.textContent = cardCorner(card);

        cardElement.appendChild(topCorner);
        cardElement.appendChild(centerSymbol);
        cardElement.appendChild(bottomCorner);

        cardElement.addEventListener("click", function() { toggleSelect(card.id); });

        playerHand.appendChild(cardElement);
    });

    refreshSelection();
}

function arrangePlayerHand() {

    const cards = playerHand.querySelectorAll(".playing-card");
    const cardCount = cards.length;

    if (cardCount === 0) return;

    const cardWidth = cards[0].offsetWidth || 70;
    const cardHeight = cards[0].offsetHeight || 100;
    const selectedCount = selectedCards.length;

    // Overlap the cards just enough for the whole hand to fit the screen width.
    const available = playerHand.clientWidth || window.innerWidth;
    const comfortableStep = cardWidth * 0.55;
    const fittingStep = cardCount > 1 ? (available - cardWidth - 8) / (cardCount - 1) : comfortableStep;
    const step = Math.max(cardWidth * 0.22, Math.min(comfortableStep, fittingStep));

    cards.forEach(function(card, index) {
        card.style.marginLeft = index === 0 ? "0px" : (step - cardWidth) + "px";
        card.style.transform = "none";
    });

    cards.forEach(function(card, index) {

        const currentCenter = card.offsetLeft + card.offsetWidth / 2;
        const distance = index - (cardCount - 1) / 2;

        const normalizedDistance = cardCount === 1
            ? 0
            : distance / ((cardCount - 1) / 2);

        // Gentle fan that stays inside the hand area
        const verticalOffset = Math.pow(normalizedDistance, 2) * cardHeight * 0.07;

        const selectedIndex = selectedCards.indexOf(card.dataset.id);
        const isSelected = selectedIndex !== -1;

        let horizontalOffset = 0;
        let lift = 0;
        let angle = normalizedDistance * 10;

        if (isSelected) {

            // Group selected cards around the centre of the hand, raised towards the table.
            const selectedSpacing = cardWidth * 0.36;
            const targetCenter =
                playerHand.clientWidth / 2 +
                (selectedIndex - (selectedCount - 1) / 2) * selectedSpacing;

            horizontalOffset = targetCenter - currentCenter;
            lift = cardHeight * 0.42;
            angle = (selectedIndex - (selectedCount - 1) / 2) * 5;
        }

        card.style.transform =
            "translate(" + horizontalOffset + "px, " +
            (verticalOffset - lift) + "px) rotate(" + angle + "deg)";

        // Later selections appear above earlier selections.
        card.style.zIndex = isSelected
            ? String(100 + selectedIndex)
            : String(index + 1);

        card.style.transformOrigin = "bottom center";
    });

}


function renderOpponents(players, currentPlayer) {

    opponentsArea.innerHTML = "";

    // Seat order starting with the player after me, so the table reads the same for everyone:
    // me at the bottom, then clockwise: left, top, right.
    const myIndex = players.findIndex(function(player) {
        return player.username === myUsername;
    });

    const opponents = myIndex === -1
        ? players.slice()
        : players.slice(myIndex + 1).concat(players.slice(0, myIndex));

    const positions = {
        1: ["top-center"],
        2: ["top-left", "top-right"],
        3: ["left", "top-center", "right"],
        4: ["left", "top-left", "top-right", "right"],
        5: ["left", "top-left", "top-center", "top-right", "right"]
    };

    opponentsArea.classList.toggle("crowded", opponents.length === 5);
    gameScreen.classList.toggle("has-sides", opponents.length >= 3);

    opponents.forEach(function(player, index) {

        const opponent = document.createElement("div");
        opponent.className = "opponent-player " + positions[opponents.length][index];

        opponent.dataset.playerId = player.id;

        opponent.classList.toggle("active-turn", player.username === currentPlayer);
        opponent.classList.toggle("offline", isOffline(player.username));
        const roster = activeRoom && activeRoom.players.find(function(p) { return p.username === player.username; });
        opponent.classList.toggle("in-voice", !!(roster && roster.inVoice));
        opponent.classList.toggle("voice-muted", !!(roster && roster.inVoice && roster.voiceMuted));

        const isSpeaking = voiceSpeakingPeers.get(player.id) === true;

        opponent.classList.toggle("speaking", isSpeaking);

        const avatar = document.createElement("div");
        avatar.className = "opponent-avatar";
        avatar.textContent = player.username.charAt(0).toUpperCase();

        const username = document.createElement("strong");
        username.textContent = player.username;

        const cardCount = document.createElement("span");
        cardCount.textContent = player.cardCount + (player.cardCount === 1 ? " CARD" : " CARDS");

        const cardBacks = document.createElement("div");
        cardBacks.className = "opponent-card-backs";

        for (let i = 0; i < player.cardCount; i++) {
            const miniCard = document.createElement("div");
            miniCard.className = "mini-card";
            cardBacks.appendChild(miniCard);
        }

        opponent.appendChild(avatar);
        opponent.appendChild(username);

        if (isOffline(player.username)) {
            const tag = document.createElement("em");
            tag.className = "offline-tag";
            tag.textContent = "RECONNECTING";
            opponent.appendChild(tag);
        }

        opponent.appendChild(cardCount);

        if (player.niko) {
            const badge = document.createElement("em");
            badge.className = "niko-badge";
            badge.textContent = "NIKO KADI!";
            opponent.appendChild(badge);
        }

        opponent.appendChild(cardBacks);
        opponentsArea.appendChild(opponent);
    });
}

// ===============================
// GAME DISPLAY
// ===============================

function renderCardFace(element, card) {

    if (!card) {
        element.innerHTML = "";
        return;
    }

    if (card.rank === "JOKER") {
        element.className = "playing-card " +
            (card.color === "Red" ? "red-card" : "black-card");

        element.innerHTML =
            '<span class="card-corner top-corner">JOKER</span>' +
            '<span class="card-symbol">★</span>' +
            '<span class="card-corner bottom-corner">JOKER</span>';

        return;
    }

    const symbol = SUIT_SYMBOLS[card.suit];

    element.className = "playing-card " +
        (cardIsRed(card) ? "red-card" : "black-card");

    element.innerHTML =
        '<span class="card-corner top-corner">' +
        card.rank + "<br>" + symbol + "</span>" +
        '<span class="card-symbol">' + symbol + "</span>" +
        '<span class="card-corner bottom-corner">' +
        card.rank + "<br>" + symbol + "</span>";
}

function renderPlayedCards(game) {

    // Remove cards from the previous fan.
    playedCardsDisplay.querySelectorAll(".recent-play-card").forEach(card => {
        card.remove();
    });

    const cards = game.recentPlay && game.recentPlay.length
        ? game.recentPlay
        : [game.topCard];

    // Show the previous top card underneath the new play.
    if (game.previousTopCard && game.recentPlay && game.recentPlay.length) {
        previousPlayedCard.style.display = "block";
        renderCardFace(previousPlayedCard, game.previousTopCard);
    } else {
        previousPlayedCard.style.display = "none";
    }

    const fanCards = [];

    // Create the additional cards in the fan.
    cards.forEach((card, index) => {

        let cardElement;

        if (index === cards.length - 1) {
            cardElement = topPlayedCard;
        } else {
            cardElement = document.createElement("div");
            cardElement.className = "playing-card recent-play-card";
            playedCardsDisplay.insertBefore(cardElement, topPlayedCard);
        }
        
        renderCardFace(cardElement, card);

       if (index !== cards.length - 1) {
           cardElement.classList.add("recent-play-card");
       }

       fanCards.push(cardElement);
       
    });

    // Arrange the cards in a fan.
    const cardWidth = topPlayedCard.offsetWidth || 90;
    const cardHeight = topPlayedCard.offsetHeight || 130;
    const spacing = cardWidth * 0.36;
    const count = fanCards.length;
    previousPlayedCard.style.transform = count === 1
    ? "translate(-68%, 6px) rotate(-7deg)"
    : "translate(-100%, 6px) rotate(-7deg)";

    fanCards.forEach((card, index) => {

        const position = index - (count - 1) / 2;
        const horizontalOffset = position * spacing;
        const angle = position * 5;
        const verticalOffset = Math.abs(position) * 2;

        card.style.display = "block";
        card.style.position = "absolute";
        card.style.left = "50%";
        card.style.top = "0";
        card.style.transform =
            "translate(" + (horizontalOffset - cardWidth / 2) +
            "px, " + verticalOffset + "px) rotate(" + angle + "deg)";

        card.style.transformOrigin = "bottom center";
        card.style.zIndex = String(index + 2);
    });
}

function showNotification(message, duration = 3000) {

    clearTimeout(turnNotificationTimer);

    turnIndicator.textContent = message;
    turnIndicator.classList.add("show");

    turnNotificationTimer = setTimeout(function() {
        if (latestGame) { updateTurnIndicator(latestGame); }
    }, duration);
}

function updateTurnIndicator(game) {

    let text;

    if (game.status === "demand") {
        text = "WAITING FOR A RESPONSE...";
    } else if (game.currentPlayer === myUsername) {
        text = "YOUR TURN!";
    } else {
        text = game.currentPlayer.toUpperCase() + "'S TURN";
    }

    turnIndicator.textContent = text;
    turnIndicator.classList.add("show");
}

function applyGameState(game) {

    latestGame = game;
    if (game.offline) { setOffline(game.offline); }
    if (game.sounds) { playSoundsForState(game); }

    renderPlayedCards(game);

    currentTrendDisplay.textContent =
        SUIT_SYMBOLS[game.currentTrend] + " " + game.currentTrend.toUpperCase() +
        (game.direction === -1 ? "  ↺" : "  ↻");

    discardCountDisplay.textContent =
        game.discardPileCount + (game.discardPileCount === 1 ? " CARD" : " CARDS");

    drawPileElement.classList.toggle("empty", game.drawPileCount === 0);
    lastDrawPileCount = game.drawPileCount;

    renderOpponents(game.players, game.currentPlayer);
    updateTurnIndicator(game);

    const myTurnUnderAttack = game.pending && game.currentPlayer === myUsername;
    pickCardButton.textContent = myTurnUnderAttack ? "Pick " + game.pending.amount : "Pick Card";

    if (roundNumberDisplay) { roundNumberDisplay.textContent = String(game.round); }

    if (game.eliminated.indexOf(myUsername) !== -1 && !iAmOut) {
        iAmOut = true;
        myHand = [];
        selectedCards = [];
        renderPlayerHand([]);
        yourCardCount.textContent = "OUT";
        [playCardButton, pickCardButton, multiSelectButton, nikoKadiButton].forEach(function(button) { button.disabled = true; });
        showActionModal(function(box) {
            addHeading(box, "YOU ARE OUT", "You can keep watching the game until it ends.");
            addChoice(box, "Keep watching", hideActionModal);
            addChoice(box, "Back to menu", function() { hideActionModal(); leaveToMenu(); }, "secondary");
        });
    }

    const me = game.players.find(function(player) { return player.username === myUsername; });
    nikoKadiButton.classList.toggle("active", !!(me && me.niko));

    if (game.activity) {
        gameActivity.textContent = game.activity;
    }
}

socket.on("game:started", function(gameData) {

    KadiAudio.sfx("start");
    lastCurrentPlayer = gameData.currentPlayer;

    gameOverInfo = null;
    iVotedRematch = false;
    iAmOut = false;
    [playCardButton, pickCardButton, multiSelectButton, nikoKadiButton].forEach(function(button) { button.disabled = false; });
    selectedCards = [];
    multiSelectMode = false;
    multiSelectButton.classList.remove("active");

    hideActionModal();
    gameActivity.textContent = "GAME STARTED. First card: " +
        gameData.startingCard.rank + " of " + gameData.startingCard.suit;
    applyGameState(Object.assign({}, gameData, { activity: gameActivity.textContent }));
    showGame();
});

socket.on("game:state", applyGameState);

socket.on("game:round-over", function(info) {
    const out = info.eliminated.join(", ");
    showNotification(info.winner + " won round " + info.round + (info.detail ? " with " + info.detail : "") + "! " + out + " is out. Next round...", 7000);
});

socket.on("game:private-hand", function(hand) {

    if (iAmOut) { return; }

    myHand = hand;
    yourCardCount.textContent = hand.length + (hand.length === 1 ? " CARD" : " CARDS");
    renderPlayerHand(hand);
});

socket.on("game:shuffle-start", function() {

    KadiAudio.sfx("shuffle");

    drawPileElement.classList.remove("empty");
    drawPileElement.classList.add("shuffling");

    setTimeout(function() {
        drawPileElement.classList.remove("shuffling");
    }, 1200);
});

// ===============================
// PROMPTS (Ace suit, double demand, game over)
// ===============================

function showActionModal(build) {
    actionModalContent.innerHTML = "";
    build(actionModalContent);
    actionModal.classList.add("active");
}

function hideActionModal() {
    actionModal.classList.remove("active");
}

function addHeading(container, title, text) {
    const heading = document.createElement("h2");
    heading.textContent = title;
    container.appendChild(heading);
    if (text) {
        const paragraph = document.createElement("p");
        paragraph.textContent = text;
        container.appendChild(paragraph);
    }
}

function addChoice(container, label, onClick, extraClass) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "action-choice" + (extraClass ? " " + extraClass : "");
    button.textContent = label;
    button.addEventListener("click", onClick);
    container.appendChild(button);
    return button;
}

function askTrendThenPlay() {

    showActionModal(function(box) {

        addHeading(box, "Choose the new trend", "Which suit should the game follow?");

        Object.keys(SUIT_SYMBOLS).forEach(function(suit) {
            const red = suit === "Hearts" || suit === "Diamonds";
            addChoice(box, SUIT_SYMBOLS[suit] + " " + suit, function() {
                hideActionModal();
                submitPlay(suit);
            }, red ? "red" : "");
        });

        addChoice(box, "Cancel", hideActionModal, "secondary");
    });
}

socket.on("game:demand-respond", function(data) {

    showActionModal(function(box) {

        addHeading(
            box,
            "DOUBLE DEMAND!",
            data.demander + " demands the " + data.card.rank + " of " + data.card.suit +
            ". You do not have it, but you hold an Ace. Play an Ace to force a new demand?"
        );

        data.aces.forEach(function(aceId) {
            const suit = aceId.split("-")[0];
            addChoice(box, "Play A " + SUIT_SYMBOLS[suit], function() {
                hideActionModal();
                socket.emit("game:demand-respond", { action: "ace", aceId: aceId }, function(response) {
                    if (!response.success) { showNotification(response.message, 4000); }
                });
            });
        });

        addChoice(box, "Do nothing", function() {
            hideActionModal();
            socket.emit("game:demand-respond", { action: "pass" }, function(response) {
                if (!response.success) { showNotification(response.message, 4000); }
            });
        }, "secondary");
    });
});

socket.on("game:demand-choose", function(data) {

    showActionModal(function(box) {

        addHeading(box, "Change your demand", "Your opponent countered with an Ace. Demand another card. If they do not drop it, you win.");

        const message = document.createElement("p");
        message.className = "modal-message";

        const grid = document.createElement("div");
        grid.className = "demand-grid";

        Object.keys(SUIT_SYMBOLS).forEach(function(suit) {
            const red = suit === "Hearts" || suit === "Diamonds";
            RANK_ORDER.forEach(function(rank) {
                const available = data.available.includes(suit + "-" + rank);
                const button = addChoice(grid, rank + SUIT_SYMBOLS[suit], function() {
                    socket.emit("game:demand-choose", { rank: rank, suit: suit }, function(response) {
                        if (!response.success) { message.textContent = response.message; return; }
                        hideActionModal();
                    });
                }, "small " + (red ? "red" : ""));
                button.disabled = !available;
            });
        });

        box.appendChild(grid);
        box.appendChild(message);
    });
});

// ===============================
// GAME OVER: play again or leave
// ===============================

let gameOverInfo = null;
let rematchInfo = { voted: [], total: 0 };
let iVotedRematch = false;

function renderGameOver() {

    if (!gameOverInfo) { return; }

    showActionModal(function(box) {

        const won = gameOverInfo.winner === myUsername;

        addHeading(
            box,
            won ? "YOU WIN!" : gameOverInfo.winner + " WINS",
            gameOverInfo.method ? "Won by: " + gameOverInfo.method + (gameOverInfo.detail ? " (" + gameOverInfo.detail + ")" : "") : ""
        );

        const status = document.createElement("p");
        status.className = "modal-message";

        if (rematchInfo.total >= 2) {

            status.textContent = rematchInfo.voted.length + " of " + rematchInfo.total + " players want to play again.";

            const again = addChoice(
                box,
                iVotedRematch ? "Waiting for the others..." : "Play again",
                function() {
                    iVotedRematch = true;
                    socket.emit("game:rematch", function(response) {
                        if (!response.success) { iVotedRematch = false; }
                        renderGameOver();
                    });
                    renderGameOver();
                }
            );

            again.disabled = iVotedRematch;

        } else {
            status.textContent = "The other players have left the game.";
        }

        box.appendChild(status);

        addChoice(box, "Leave game", function() {
            hideActionModal();
            leaveToMenu();
        }, "secondary");
    });
}

socket.on("game:over", function(result) {

    setTimeout(function() {
        KadiAudio.duck(5000);
        KadiAudio.sfx(result.winner === myUsername ? "win" : "lose");
    }, 900);

    gameOverInfo = result;
    iVotedRematch = false;
    hideActionModal();
    renderGameOver();
});

socket.on("game:rematch-update", function(info) {

    rematchInfo = info;

    if (gameOverInfo) { renderGameOver(); }
});

// ===============================
// RECEIVE LIVE ROOM UPDATES
// ===============================

socket.on("room:update", function(roomData) {

    if (activeRoom && roomData.code === activeRoom.code) {
        if (lastRoomPlayerCount !== null && roomData.players.length > lastRoomPlayerCount) { KadiAudio.sfx("join"); }
        if (lastRoomPlayerCount !== null && roomData.players.length < lastRoomPlayerCount) { KadiAudio.sfx("leave"); }
        lastRoomPlayerCount = roomData.players.length;
        activeRoom = roomData;
        setOffline(roomData.players.filter(function(p) { return p.connected === false; }));
        updateLobby();
    }
});

function resetClientToMenu() {

    activeRoom = null;
    latestGame = null;
    lastRoomPlayerCount = null;
    lastCurrentPlayer = null;
    gameOverInfo = null;
    iVotedRematch = false;
    iAmOut = false;
    [playCardButton, pickCardButton, multiSelectButton, nikoKadiButton].forEach(function(button) { button.disabled = false; });
    myHand = [];
    selectedCards = [];
    multiSelectMode = false;

    hideActionModal();
    KadiAudio.music("lobby");
    document.body.classList.remove("in-game");
    gameScreen.classList.remove("active");
    lobbyScreen.classList.remove("active");
    roomMenu.style.display = "";
    lobbyCopyCodeBtn.textContent = "Copy Code";

    playerHand.innerHTML = "";
    opponentsArea.innerHTML = "";
    pickCardButton.textContent = "Pick Card";
    multiSelectButton.classList.remove("active");

    setOffline([]);
}

function leaveToMenu() {

    // Stop microphone and disconnect voice chat
    leaveVoiceChat();
    clearSession();

    socket.emit("room:leave", function() {
        resetClientToMenu();
    });
}

// ===============================
// CREATE ROOM WINDOW
// ===============================

createRoomBtn.addEventListener("click", function() {

    generatedRoomCode.textContent = "--------";

    createUsername.value = "";
    createRoomMessage.textContent = "";

    copyRoomCodeBtn.textContent = "Copy Code";

    openModal(createModal);

});
//===============================
// PLAY CARD BUTTON
// ===============================  
// ===============================
// PLAY, MULTI-SELECT, PICK, NIKO KADI, LEAVE
// ===============================

function submitPlay(trend) {

    socket.emit("game:play-card", { cardIds: selectedCards.slice(), trend: trend }, function(response) {

        if (!response.success && !response.penalty) {
            showNotification(response.message, 4500);
            return;
        }

        if (response.penalty) {
            showNotification(response.message, 5000);
        }

        clearSelection();
    });
}

playCardButton.addEventListener("click", function() {

    if (selectedCards.length === 0) {
        showNotification("Select at least one card.", 2500);
        return;
    }

    const chosen = selectedCards.map(function(id) {
        return myHand.find(function(card) { return card.id === id; });
    });

    // Aces let you pick the new trend, except a normal Ace cancelling an attack (it keeps its own suit)
    const allAces = chosen.every(function(card) { return card && card.rank === "A"; });
    const underAttack = latestGame && latestGame.pending;
    const hasSpadesAce = chosen.some(function(card) { return card && card.id === "Spades-A"; });
    const opposingWin = latestGame && latestGame.status === "oppose";
    if (allAces && !opposingWin && (!underAttack || hasSpadesAce)) {
        askTrendThenPlay();
        return;
    }

    submitPlay();
});

multiSelectButton.addEventListener("click", function() {

    multiSelectMode = !multiSelectMode;
    multiSelectButton.classList.toggle("active", multiSelectMode);

    if (multiSelectMode) {
        showNotification("Tap cards in the order you want to play them.", 3500);
    } else {
        selectedCards = [];
        refreshSelection();
        showNotification("Multi-select mode off.", 2000);
    }
});

pickCardButton.addEventListener("click", function() {

    socket.emit("game:draw-card", function(response) {

        if (!response.success) {
            showNotification(response.message, 4000);
            return;
        }

        clearSelection();
    });
});

nikoKadiButton.addEventListener("click", function() {

    socket.emit("game:niko-kadi", function(response) {

        if (!response.success) {
            showNotification(response.message, 6000);
        }
    });
});

leaveGameButton.addEventListener("click", leaveToMenu);

// ===============================
// CREATE ROOM ON SERVER
// ===============================

enterLobbyBtn.addEventListener("click", function() {

    const username = createUsername.value.trim();
    const capacity = Number(roomCapacity.value);

    if (username === "") {

        createRoomMessage.textContent =
            "Please enter a username.";

        return;
    }

    if (!socket.connected) {

        createRoomMessage.textContent =
            "Not connected to the server. Please wait.";

        return;
    }

    enterLobbyBtn.disabled = true;

    socket.emit("room:create", {
        username: username,
        capacity: capacity
    }, function(response) {

        enterLobbyBtn.disabled = false;

        if (!response.success) {

            createRoomMessage.textContent = response.message;
            return;

        }

        activeRoom = response.room;
        myUsername = username;
        saveSession(response.playerId, activeRoom.code, username);

        generatedRoomCode.textContent = activeRoom.code;


       showLobby();

       // Automatically join voice chat
       joinVoiceChat();

    });

});


// ===============================
// COPY ROOM CODE IN CREATE WINDOW
// ===============================

copyRoomCodeBtn.addEventListener("click", async function() {

    if (!activeRoom) {

        createRoomMessage.textContent =
            "Enter the lobby first to generate your room code.";

        return;
    }

    try {

        await navigator.clipboard.writeText(activeRoom.code);

        copyRoomCodeBtn.textContent = "Copied!";

    } catch (error) {

        createRoomMessage.textContent =
            "Please copy this code manually: " + activeRoom.code;

    }

});


// ===============================
// OPEN JOIN WINDOW
// ===============================

openJoinBtn.addEventListener("click", function() {

    joinRoomCode.value = "";
    joinUsername.value = "";
    joinRoomMessage.textContent = "";

    openModal(joinModal);

});


// ===============================
// JOIN ROOM ON SERVER
// ===============================

joinRoomBtn.addEventListener("click", function() {

    const code = joinRoomCode.value.trim();
    const username = joinUsername.value.trim();

    if (!/^\d{8}$/.test(code)) {

        joinRoomMessage.textContent =
            "Enter a valid 8-digit room code.";

        return;
    }

    if (username === "") {

        joinRoomMessage.textContent =
            "Please enter a username.";

        return;
    }

    if (!socket.connected) {

        joinRoomMessage.textContent =
            "Not connected to the server. Please wait.";

        return;
    }

    joinRoomBtn.disabled = true;

    socket.emit("room:join", {
        code: code,
        username: username
    }, function(response) {

        joinRoomBtn.disabled = false;

        if (!response.success) {

            joinRoomMessage.textContent = response.message;
            return;

        }

        activeRoom = response.room;
        myUsername = username;
        saveSession(response.playerId, activeRoom.code, username);

      showLobby();

      // Automatically join voice chat
      joinVoiceChat();

    });

});


// ===============================
// COPY CODE FROM LOBBY
// ===============================

lobbyCopyCodeBtn.addEventListener("click", async function() {

    if (!activeRoom) {
        return;
    }

    try {

        await navigator.clipboard.writeText(activeRoom.code);

        lobbyCopyCodeBtn.textContent = "Copied!";

    } catch (error) {

        lobbyStatusMessage.textContent =
            "Room code: " + activeRoom.code;

    }

});


// ===============================
// LEAVE ROOM
// ===============================

leaveLobbyBtn.addEventListener("click", function() {

    if (!activeRoom) {
        return;
    }

    leaveLobbyBtn.disabled = true;
    clearSession();

    socket.emit("room:leave", function(response) {

        leaveLobbyBtn.disabled = false;

        activeRoom = null;

        lobbyScreen.classList.remove("active");

        roomMenu.style.display = "";

        lobbyCopyCodeBtn.textContent = "Copy Code";


    });

});


// ===============================
// CLOSE BUTTONS
// ===============================

document.querySelectorAll(".close-modal").forEach(function(button) {

    button.addEventListener("click", function() {

        const modalId = button.dataset.close;

        closeModal(document.getElementById(modalId));

    });

});


// CLOSE WHEN CLICKING OUTSIDE

document.querySelectorAll(".modal:not(.action-modal)").forEach(function(modal) {

    modal.addEventListener("click", function(event) {

        if (event.target === modal) {
            closeModal(modal);
        }

    });

});


// CLOSE USING ESCAPE

document.addEventListener("keydown", function(event) {

    if (event.key === "Escape") {

        closeModal(createModal);
        closeModal(joinModal);

    }

});

// ===============================
// STARTING CARD VOTING
// ===============================

cardVoteButtons.forEach(function(button) {

    button.addEventListener("click", function() {

        const cards = Number(button.dataset.cards);

        if (!activeRoom) {
            return;
        }

        socket.emit("room:vote-starting-cards", {
            cards: cards
        }, function(response) {

            if (!response.success) {

                cardVoteStatus.textContent = response.message;
                return;

            }

            updateLobby();

        });

    });

});

window.addEventListener("resize", arrangePlayerHand);

// ===============================
// SOUND: theme songs, switches, sound effects
// ===============================

KadiAudio.music("lobby");

KadiAudio.onChange(function(audioState) {
    document.querySelectorAll(".sound-btn[data-sound]").forEach(function(button) {
        const on = button.dataset.sound === "music" ? audioState.music : audioState.sfx;
        button.classList.toggle("off", !on);
        if (button.dataset.sound === "sfx") { button.innerHTML = on ? "&#128266;" : "&#128263;"; }
    });
});

document.querySelectorAll(".sound-btn[data-sound]").forEach(function(button) {
    button.addEventListener("click", function() {
        if (button.dataset.sound === "music") { KadiAudio.toggleMusic(); } else { KadiAudio.toggleSfx(); }
    });
});

// soft click on every normal button
document.addEventListener("click", function(event) {
    const button = event.target.closest("button");
    if (button && !button.classList.contains("sound-btn")) { KadiAudio.sfx("click"); }
});

// what each game event sounds like for THIS player
function playGameSound(sound) {

    switch (sound.n) {
        case "attack":
        case "stack":
        case "kickback":
            if (sound.target === myUsername) {
                KadiAudio.sfx("attacked", { big: sound.big });
            } else {
                KadiAudio.sfx(sound.n, { big: sound.big });
            }
            break;
        case "pickAttack":
            KadiAudio.sfx("pickAttack", { count: sound.count });
            break;
        case "roundWin":
            KadiAudio.sfx(sound.who === myUsername ? "roundWin" : "roundOther");
            break;
        case "out":
            KadiAudio.sfx(sound.target === myUsername ? "lose" : "out");
            break;
        default:
            KadiAudio.sfx(sound.n);
    }
}

let lastCurrentPlayer = null;
let lastRoomPlayerCount = null;

function playSoundsForState(game) {

    (game.sounds || []).forEach(function(sound, index) {
        setTimeout(function() { playGameSound(sound); }, index * 380);
    });

    // a soft ping when it becomes your turn
    if (game.status !== "over" && game.currentPlayer === myUsername && lastCurrentPlayer !== myUsername) {
        setTimeout(function() { KadiAudio.sfx("turn"); }, (game.sounds || []).length * 380 + 350);
    }

    lastCurrentPlayer = game.currentPlayer;
}


// ===============================
// CONNECTION: stay in the game through slow or lost networks
// ===============================
//
// Your seat is saved in this browser tab. If the connection drops (weak signal, switching networks, a refreshed page)
// the server keeps your seat, cards and turn for GRACE_SECONDS while this page reconnects by itself and puts you back.

const GRACE_SECONDS = 60;
const SESSION_KEY = "kadi.session";

function saveSession(playerId, code, username) {
    try { sessionStorage.setItem(SESSION_KEY, JSON.stringify({ playerId: playerId, code: code, username: username })); } catch (e) { /* private mode */ }
}

function loadSession() {
    try {
        const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
        return saved && saved.playerId && saved.code ? saved : null;
    } catch (e) { return null; }
}

function clearSession() {
    try { sessionStorage.removeItem(SESSION_KEY); } catch (e) { /* ignore */ }
}

// ----- other players who are reconnecting -----

let offlineEntries = [];

function setOffline(list) {
    offlineEntries = (list || []).map(function(p) { return { username: p.username, until: Date.now() + (p.msLeft || 0) }; });
    renderOfflineBanner();
    if (latestGame && gameScreen.classList.contains("active")) { renderOpponents(latestGame.players, latestGame.currentPlayer); }
    if (activeRoom && lobbyScreen.classList.contains("active")) { updateLobby(); }
}

function isOffline(name) {
    return offlineEntries.some(function(entry) { return entry.username === name; });
}

const offlineBanner = document.getElementById("offline-banner");

function renderOfflineBanner() {

    const now = Date.now();

    if (offlineEntries.length === 0) {
        offlineBanner.classList.remove("show");
        return;
    }

    offlineBanner.textContent = offlineEntries.map(function(entry) {
        const seconds = Math.max(0, Math.ceil((entry.until - now) / 1000));
        return entry.username + " lost connection. Waiting " + seconds + "s for them to come back";
    }).join("   |   ");

    offlineBanner.classList.add("show");
}

setInterval(renderOfflineBanner, 500);

// ----- small message at the bottom of the screen -----

const toastElement = document.getElementById("toast");
let toastTimer = null;

function showToast(message) {
    toastElement.textContent = message;
    toastElement.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function() { toastElement.classList.remove("show"); }, 3500);
}

// ----- the full-screen "reconnecting" message (it also stops taps while there is no connection) -----

const connectionOverlay = document.getElementById("connection-overlay");
const connectionTitle = document.getElementById("connection-title");
const connectionDetail = document.getElementById("connection-detail");
const connectionSpinner = document.getElementById("connection-spinner");
const connectionButton = document.getElementById("connection-btn");

let overlayButtonAction = null;
let overlayTimer = null;
let overlayDelay = null;
let offlineSince = 0;
let reconnectAttempts = 0;

function showOverlay(options) {
    connectionTitle.textContent = options.title;
    connectionDetail.textContent = options.detail || "";
    connectionSpinner.style.display = options.spinner ? "" : "none";
    connectionButton.textContent = options.button || "";
    connectionButton.style.display = options.button ? "" : "none";
    overlayButtonAction = options.onButton || null;
    connectionOverlay.classList.add("show");
}

function hideOverlay() {
    clearTimeout(overlayDelay);
    clearInterval(overlayTimer);
    overlayTimer = null;
    connectionOverlay.classList.remove("show");
}

connectionButton.addEventListener("click", function() {
    if (overlayButtonAction) { overlayButtonAction(); }
});

function reconnectingText() {

    const grace = activeRoom && activeRoom.graceMs ? Math.round(activeRoom.graceMs / 1000) : GRACE_SECONDS;
    const left = grace - Math.floor((Date.now() - offlineSince) / 1000);

    const first = left > 0
        ? "Trying to reconnect. Your seat and cards are kept for " + left + " more seconds."
        : "Still trying to reconnect. You may already have been removed from the room.";

    return first + (reconnectAttempts > 1 ? " (attempt " + reconnectAttempts + ")" : "");
}

function showReconnecting(title) {

    showOverlay({
        title: title || "Connection lost",
        detail: reconnectingText(),
        spinner: true,
        button: "Leave game",
        onButton: giveUpReconnecting
    });

    clearInterval(overlayTimer);
    overlayTimer = setInterval(function() { connectionDetail.textContent = reconnectingText(); }, 500);
}

// The player chose not to wait any longer.
function giveUpReconnecting() {
    clearSession();
    hideOverlay();
    leaveVoiceChat();
    resetClientToMenu();
}

// The server no longer has this seat (it was away too long, or the room closed).
function seatLost(message) {
    clearSession();
    leaveVoiceChat();
    resetClientToMenu();
    showOverlay({
        title: "You are no longer in the room",
        detail: message || "The room closed, or you were offline for too long.",
        spinner: false,
        button: "OK",
        onButton: hideOverlay
    });
}

// Put the player back exactly where they were.
function restoreSession(response) {

    const firstRestore = !activeRoom;

    activeRoom = response.room;
    myUsername = response.username;
    lastRoomPlayerCount = activeRoom.players.length;
    setOffline(activeRoom.players.filter(function(p) { return p.connected === false; }));

    roomMenu.style.display = "none";

    if (response.inGame) { showGame(); } else { showLobby(); }

    hideOverlay();
    reconnectAttempts = 0;
    showToast(firstRestore ? "Welcome back" : "Back online");

    // voice: rejoin with the microphone that is still open (or ask again after a page refresh)
    if (voiceRejoinAfterReconnect) {
        voiceRejoinAfterReconnect = false;
        joinVoiceChat({ reuseStream: true });
    } else if (firstRestore) {
        joinVoiceChat();
    }
}

socket.on("connect", function() {

    clearTimeout(overlayDelay);

    const session = loadSession();

    if (!session) {
        hideOverlay();
        return;
    }

    socket.emit("room:rejoin", { code: session.code, playerId: session.playerId }, function(response) {
        if (!response || !response.success) {
            seatLost(response && response.message);
            return;
        }
        restoreSession(response);
    });
});

socket.on("disconnect", function(reason) {

    if (!loadSession()) { return; }

    offlineSince = Date.now();
    reconnectAttempts = 0;

    // very short blips are not worth a full-screen message
    clearTimeout(overlayDelay);
    overlayDelay = setTimeout(function() { showReconnecting("Connection lost"); }, 700);

    // the server asked us to leave (it does not do this normally): come back anyway
    if (reason === "io server disconnect") { socket.connect(); }
});

socket.io.on("reconnect_attempt", function(attempt) {
    reconnectAttempts = attempt;
});

// The same seat was opened in another tab or window: this one steps aside.
socket.on("session:replaced", function() {
    clearSession();
    leaveVoiceChat();
    resetClientToMenu();
    showOverlay({
        title: "Opened in another window",
        detail: "This game is now open in another tab or window.",
        spinner: false,
        button: "OK",
        onButton: hideOverlay
    });
});

// Try again at once when the network comes back or the tab is opened again.
window.addEventListener("online", function() {
    if (!socket.connected) { socket.connect(); }
});

document.addEventListener("visibilitychange", function() {
    if (!document.hidden && !socket.connected && loadSession()) { socket.connect(); }
});

// A page refresh with a saved seat: say so straight away instead of flashing the menu.
if (loadSession()) {
    offlineSince = Date.now();
    showReconnecting("Reconnecting to your game...");
}


// ===============================
// "YOU ARE MUTED" NUDGE
// ===============================
// If the microphone picks up talking while you are muted (and friends are in voice), say so.
// A separate copy of the microphone is listened to, because a muted microphone only gives silence.

let nudgeStream = null;
let nudgeContext = null;
let nudgeTimer = null;
let nudgeLoudTimes = [];
let nudgeLastShown = 0;
let nudgeAnalyser = null;
let nudgeData = null;

function startMutedNudge() {

    stopMutedNudge();

    if (!localVoiceStream) { return; }

    try {
        const Ctor = window.AudioContext || window.webkitAudioContext;
        nudgeContext = new Ctor();
        nudgeStream = localVoiceStream.clone();
        // the copy must stay switched on, even when the real microphone is muted (a clone inherits the muted state)
        nudgeStream.getAudioTracks().forEach(function(track) { track.enabled = true; });
        const analyser = nudgeContext.createAnalyser();
        nudgeAnalyser = analyser;
        analyser.fftSize = 512;
        nudgeContext.createMediaStreamSource(nudgeStream).connect(analyser);
        const data = new Uint8Array(analyser.fftSize);
        nudgeData = data;

        nudgeTimer = setInterval(function() {

            if (!voiceJoined || !voiceMuted || voicePeers.size === 0) { nudgeLoudTimes = []; return; }

            analyser.getByteTimeDomainData(data);
            let sum = 0;
            for (let i = 0; i < data.length; i++) { const v = (data[i] - 128) / 128; sum += v * v; }
            const now = Date.now();

            if (Math.sqrt(sum / data.length) > 0.04) { nudgeLoudTimes.push(now); }

            // talking = several loud moments within the last few seconds (speech has pauses, so no steady loudness is needed)
            nudgeLoudTimes = nudgeLoudTimes.filter(function(t) { return now - t < 4000; });

            if (nudgeLoudTimes.length >= 4 && now - nudgeLastShown > 25000) {
                nudgeLastShown = now;
                nudgeLoudTimes = [];
                showToast("You are muted. Your friends cannot hear you. Tap the mic button");
                voiceMicButtons.forEach(function(button) {
                    button.classList.add("nudge");
                    setTimeout(function() { button.classList.remove("nudge"); }, 4000);
                });
            }
        }, 150);
    } catch (error) {
        console.warn("Could not start the muted-microphone reminder:", error);
    }
}

function stopMutedNudge() {
    clearInterval(nudgeTimer);
    nudgeTimer = null;
        nudgeLoudTimes = [];
    nudgeAnalyser = null;
    if (nudgeStream) { nudgeStream.getTracks().forEach(function(track) { track.stop(); }); nudgeStream = null; }
    if (nudgeContext) { try { nudgeContext.close(); } catch (e) { /* ignore */ } nudgeContext = null; }
}


// ===============================
// BLOCKED AUDIO: ONE TAP STARTS IT
// ===============================
document.addEventListener("pointerdown", function() {
    if (voiceBlockedAudio.size === 0) { return; }
    voiceAudioElements.forEach(function(audio, peerId) {
        if (voiceBlockedAudio.has(peerId)) {
            audio.play().then(function() { voiceBlockedAudio.delete(peerId); }).catch(function() { /* still blocked */ });
        }
    });
});

// ===============================
// VOICE CHECK: WHY CAN'T WE HEAR EACH OTHER?
// ===============================

// How loud is my microphone right now (0 to 1)? Works while muted too.
function currentMicLevel() {
    if (!nudgeAnalyser || !nudgeData) { return null; }
    nudgeAnalyser.getByteTimeDomainData(nudgeData);
    let sum = 0;
    for (let i = 0; i < nudgeData.length; i++) { const v = (nudgeData[i] - 128) / 128; sum += v * v; }
    return Math.min(1, Math.sqrt(sum / nudgeData.length) * 4);
}

// Read what one connection is really doing
async function readVoicePeer(peerId, peer, previous) {

    const reports = {};
    (await peer.getStats()).forEach(function(r) { reports[r.id] = r; });

    let inbound = null, outbound = null, remoteInbound = null, pair = null, transport = null;

    Object.keys(reports).forEach(function(id) {
        const r = reports[id];
        if (r.type === "inbound-rtp" && r.kind === "audio") { inbound = r; }
        if (r.type === "outbound-rtp" && r.kind === "audio") { outbound = r; }
        if (r.type === "remote-inbound-rtp" && r.kind === "audio") { remoteInbound = r; }
        if (r.type === "transport") { transport = r; }
    });

    if (transport && transport.selectedCandidatePairId) { pair = reports[transport.selectedCandidatePairId]; }
    if (!pair) {
        Object.keys(reports).forEach(function(id) {
            const r = reports[id];
            if (r.type === "candidate-pair" && r.state === "succeeded" && (r.nominated || r.selected)) { pair = r; }
        });
    }

    let route = "";
    if (pair) {
        const local = reports[pair.localCandidateId];
        const remote = reports[pair.remoteCandidateId];
        const types = [local && local.candidateType, remote && remote.candidateType];
        route = types.indexOf("relay") !== -1 ? "through the relay" : "direct";
    }

    const energy = inbound ? (inbound.totalAudioEnergy || 0) : 0;
    const sent = outbound ? (outbound.bytesSent || 0) : 0;

    return {
                state: peer.connectionState,
        iceState: peer.iceConnectionState,
        signaling: peer.signalingState,
        route: route,
        hearsNow: previous ? energy - previous.energy > 0.0003 : false,
        sendingNow: previous ? sent - previous.sent > 200 : false,
        energy: energy,
        sent: sent,
        receivedByThem: !!remoteInbound,
        roundTrip: remoteInbound && remoteInbound.roundTripTime ? Math.round(remoteInbound.roundTripTime * 1000) : null
    };
}

// Why is this connection not working? Say it in plain words.
function explainVoiceProblem(peerId, peer) {

    const diag = voicePeerDiag.get(peerId) || { candidates: {}, errors: [], problems: [], gatheringDone: false, createdAt: Date.now() };
    const role = voicePeerRoles.get(peerId) || {};
    const age = (Date.now() - (diag.createdAt || Date.now())) / 1000;
    const found = diag.candidates;
    const tips = [];

    if (peer.signalingState === "have-local-offer" && age > 8) {
        tips.push("They have not answered yet. Their page may be closed, locked or offline.");
    }

    if (voiceRelayError) {
        tips.push("Relay problem: " + voiceRelayError + ".");
    } else if (!voiceRelayAvailable) {
        tips.push("No relay server is set up.");
    } else if (diag.gatheringDone && !found.relay) {
        const rejected = diag.errors.some(function(e) { return e.code === 401 || e.code === 403; });
        tips.push(rejected
            ? "The relay server refused the login. The relay settings on the server need checking."
            : "Your device could not reach the relay server. Try another network or check your internet.");
    }

    if (role.resets) { tips.push("The connection was rebuilt " + role.resets + " time(s)."); }

    if (diag.problems.length) { tips.push("Last problem: " + diag.problems[diag.problems.length - 1] + "."); }

    return tips.join(" ");
}

// The technical facts, for the copied report
function voiceTechnicalLine(peerId, peer) {

    const diag = voicePeerDiag.get(peerId) || { candidates: {}, errors: [] };
    const found = diag.candidates;

    return "ice=" + peer.iceConnectionState + " signaling=" + peer.signalingState +
        " paths(direct/stun/relay)=" + (found.host || 0) + "/" + (found.srflx || 0) + "/" + (found.relay || 0) +
        (diag.errors.length ? " ice-errors=" + diag.errors.map(function(e) { return e.code + "@" + (e.host || "?"); }).join(",") : "");
}

function openVoiceInfo() {

    const previous = new Map();
    let timer = null;
    let lastReport = "";

    showActionModal(function(box) {

        addHeading(box, "Voice check", "This shows why you might not hear someone (or why they might not hear you).");

        const summary = document.createElement("p");
        summary.className = "voice-check-summary";
        box.appendChild(summary);

        const meter = document.createElement("div");
        meter.className = "voice-meter";
        const meterFill = document.createElement("div");
        meterFill.className = "voice-meter-fill";
        meter.appendChild(meterFill);
        box.appendChild(meter);

        const list = document.createElement("div");
        list.className = "voice-check-list";
        box.appendChild(list);

        addChoice(box, "Copy this report", function() {
            try { navigator.clipboard.writeText(lastReport); showToast("Report copied"); } catch (e) { showToast("Could not copy"); }
        }, "secondary");

        addChoice(box, "Close", function() {
            clearInterval(timer);
            hideActionModal();
        });

        async function refresh() {

            if (!actionModal.classList.contains("active")) { clearInterval(timer); return; }

            const lines = [];

            if (!voiceJoined) {
                summary.textContent = "You are not in voice chat. Tap the microphone button to join.";
                list.innerHTML = "";
                meterFill.style.width = "0%";
                lastReport = "Not in voice chat";
                return;
            }

            const level = currentMicLevel();
            meterFill.style.width = Math.round((level || 0) * 100) + "%";

            const micLine = voiceMuted
                ? "Your microphone is MUTED, so nobody can hear you. Tap the microphone button to unmute."
                : (level !== null && level < 0.02
                    ? "Your microphone is on, but I hear nothing from it. Speak, or check your device's microphone."
                    : "Your microphone is on.");
            summary.textContent = micLine + (voiceRelayError ? " Relay problem: " + voiceRelayError + "." : (voiceRelayAvailable ? "" : " (No relay server is set up, so some networks cannot connect.)"));
            lines.push(micLine);

            const rows = [];

            for (const [peerId, peer] of voicePeers) {

                const info = await readVoicePeer(peerId, peer, previous.get(peerId));
                previous.set(peerId, info);

                const name = voiceNameOf(peerId);
                const roster = activeRoom && activeRoom.players.find(function(p) { return p.username === name; });
                const theyMuted = !!(roster && roster.voiceMuted);

                let verdict;
                let good = false;

                if (info.state !== "connected") {

                    const why = explainVoiceProblem(peerId, peer);
                    const young = info.state === "connecting" || info.state === "new";

                    verdict = (young ? "Connecting..." : "Not connected. Trying again.") + (why ? " " + why : "");

                } else {
                    const hear = info.hearsNow ? "You can hear them." : (theyMuted ? "They are muted, so you hear nothing." : "Connected. You have not heard them speak yet.");
                    const heard = voiceMuted ? "They cannot hear you (you are muted)."
                        : info.sendingNow ? "Your voice is reaching them." : "Your voice is not being sent yet.";
                    verdict = hear + " " + heard;
                    good = true;
                }

                rows.push({ name: name, verdict: verdict, route: info.route, good: good, ping: info.roundTrip });
                lines.push(name + ": " + info.state + (info.route ? " (" + info.route + ")" : "") + " - " + verdict + "\n    " + voiceTechnicalLine(peerId, peer));
            }

            list.innerHTML = "";

            if (rows.length === 0) {
                const empty = document.createElement("p");
                empty.textContent = "Nobody else is in voice chat yet.";
                list.appendChild(empty);
            }

            rows.forEach(function(row) {
                const item = document.createElement("div");
                item.className = "voice-check-row " + (row.good ? "good" : "bad");
                const title = document.createElement("strong");
                title.textContent = row.name + (row.route ? "  (" + row.route + (row.ping ? ", " + row.ping + " ms" : "") + ")" : "");
                const text = document.createElement("span");
                text.textContent = row.verdict;
                item.appendChild(title);
                item.appendChild(text);
                list.appendChild(item);
            });

            lastReport = lines.join("\n");
        }

        refresh();
        timer = setInterval(refresh, 1000);
    });
}

document.querySelectorAll(".voice-info-btn").forEach(function(button) {
    button.addEventListener("click", openVoiceInfo);
});


// ===============================
// VOICE SELF-REPAIR
// ===============================
// Every few seconds the page asks the server "who is really in voice right now?" and fixes what it finds:
// a connection to someone who is no longer there is removed, a missing connection is created, and a connection
// that has been stuck for 20 seconds is rebuilt from scratch. So one lost message can never break voice for good.

function startVoiceReconcile() {
    stopVoiceReconcile();
    voiceReconcileTimer = setInterval(reconcileVoicePeers, 6000);
    voiceReconcileFirst = setTimeout(reconcileVoicePeers, 1500);
}

function stopVoiceReconcile() {
    clearInterval(voiceReconcileTimer);
    clearTimeout(voiceReconcileFirst);
    voiceReconcileTimer = null;
    voiceReconcileFirst = null;
}

function reconcileVoicePeers() {

    if (!voiceJoined || !socket.connected) { return; }

    socket.emit("voice:peers", function(response) {

        if (!response || !response.success || !voiceJoined) { return; }

        myVoiceId = response.self;
        myVoiceSeq = response.seq;

        const live = new Set(response.peers.map(function(p) { return p.id; }));

        // connections to people who are no longer in voice chat
        Array.from(voicePeers.keys()).forEach(function(id) {
            if (!live.has(id)) { closeVoicePeer(id); }
        });

        const now = Date.now();

        response.peers.forEach(function(player) {

            voicePeerSeq.set(player.id, player.seq);

            // someone is in voice chat and we have no connection to them: create it (the later joiner starts it)
            if (!voicePeers.has(player.id)) {
                createVoicePeer(player.id, player.username, myVoiceSeq > player.seq);
                return;
            }

            voicePeerUsernames.set(player.id, player.username);

            const peer = voicePeers.get(player.id);
            const role = voicePeerRoles.get(player.id);

            if (!role) { return; }

            if (peer.connectionState === "connected") {
                role.stuckSince = 0;
                return;
            }

            if (!role.stuckSince) { role.stuckSince = now; return; }

            if (now - role.stuckSince > 20000 && (role.resets || 0) < 6) {
                hardResetVoicePeer(player.id);
            }
        });
    });
}

// Throw a stuck connection away and start it again from scratch
function hardResetVoicePeer(peerId) {

    if (!voiceJoined || !voicePeers.has(peerId)) { return; }

    const previous = voicePeerRoles.get(peerId) || {};
    const resets = (previous.resets || 0) + 1;
    const name = voicePeerUsernames.get(peerId) || "";
    const seq = voicePeerSeq.get(peerId) || 0;

    closeVoicePeer(peerId);
    createVoicePeer(peerId, name, myVoiceSeq > seq);

    const role = voicePeerRoles.get(peerId);
    if (role) { role.resets = resets; }

    console.warn("VOICE: rebuilt the connection to", name || peerId, "(attempt " + resets + ")");
}
