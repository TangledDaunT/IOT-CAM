import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Settings, Video, Mic, Activity, Users, UserCheck, BarChart2, Settings as SettingsIcon, Camera as CameraIcon, Crosshair } from 'lucide-react';
import { RoomState, FaceStatus, PostureStatus, WorkIntensity, AppEvent, Settings as AppSettings, Zones } from './types';

const DEFAULT_SETTINGS: AppSettings = {
  slumpAngleThreshold: 150,
  keystrokeSensitivity: 0.05,
  faceMatchDistance: 0.5,
  mqttUrl: 'ws://localhost:9001',
  mqttUser: '',
  mqttPass: '',
  mqttTopic: 'home/room-tracker',
};

export default function App() {
  // --- STATE ---
  const [devices, setDevices] = useState<{ cameras: MediaDeviceInfo[], mics: MediaDeviceInfo[] }>({ cameras: [], mics: [] });
  const [selectedCamera, setSelectedCamera] = useState<string>('');
  const [selectedMic, setSelectedMic] = useState<string>('');
  
  const [roomState, setRoomState] = useState<RoomState>('Room Empty');
  const [personCount, setPersonCount] = useState<number>(0);
  const [faceStatus, setFaceStatus] = useState<FaceStatus>('No Face');
  const [posture, setPosture] = useState<PostureStatus>('N/A');
  const [kpm, setKpm] = useState<number>(0);
  const [workIntensity, setWorkIntensity] = useState<WorkIntensity>('Idle');
  
  const [events, setEvents] = useState<AppEvent[]>([]);
  const [settings, setSettings] = useState<AppSettings>(() => {
    const saved = localStorage.getItem('tracker_settings');
    return saved ? JSON.parse(saved) : DEFAULT_SETTINGS;
  });
  
  const [zones, setZones] = useState<Zones>(() => {
    const saved = localStorage.getItem('tracker_zones');
    return saved ? JSON.parse(saved) : { desk: null, bed: null };
  });

  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isEnrollmentOpen, setIsEnrollmentOpen] = useState(false);
  const [isCalibrationOpen, setIsCalibrationOpen] = useState(false);
  const [mqttStatus, setMqttStatus] = useState<'Disconnected' | 'Connected' | 'Error'>('Disconnected');
  const [modelsLoaded, setModelsLoaded] = useState(false);
  const [showSlumpAlert, setShowSlumpAlert] = useState(false);

  // --- REFS ---
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const chartCanvasRef = useRef<HTMLCanvasElement>(null);
  
  const poseRef = useRef<any>(null);
  const objectDetectorRef = useRef<any>(null);
  const mqttClientRef = useRef<any>(null);
  const chartRef = useRef<any>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const lastRoomStateRef = useRef<RoomState>('Room Empty');
  const lastPersonCountRef = useRef<number>(0);
  const lastFaceStatusRef = useRef<FaceStatus>('No Face');
  const lastPostureRef = useRef<PostureStatus>('N/A');
  const lastKpmRef = useRef<number>(0);
  const lastWorkIntensityRef = useRef<WorkIntensity>('Idle');
  
  const kpmHistoryRef = useRef<number[]>([]);
  const keystrokesRef = useRef<number[]>([]);
  
  const ownerDescriptorRef = useRef<Float32Array | null>(null);
  const slumpCooldownRef = useRef<number>(0);
  const emptyRoomTimerRef = useRef<number | null>(null);
  const lastCentroidRef = useRef<{x: number, y: number} | null>(null);

  // --- ML CALLBACKS & HELPERS ---
  const publishMqtt = useCallback((topicSuffix: string, payload: string | number) => {
    if (mqttClientRef.current) {
      mqttClientRef.current.publish(`${settings.mqttTopic}/${topicSuffix}`, String(payload), { qos: 1 });
    }
  }, [settings.mqttTopic]);

  const addEvent = useCallback((message: string, type: AppEvent['type']) => {
    const newEvent: AppEvent = {
      id: Math.random().toString(36).substr(2, 9),
      timestamp: new Date().toISOString(),
      message,
      type
    };
    setEvents(prev => [newEvent, ...prev].slice(0, 50));
    
    // Publish MQTT
    if (mqttClientRef.current) {
      mqttClientRef.current.publish(`${settings.mqttTopic}/last_event`, JSON.stringify({ event: message, timestamp: newEvent.timestamp }), { qos: 1 });
    }
  }, [settings.mqttTopic]);

  const onPoseResults = useCallback((results: any) => {
    if (!canvasRef.current || !videoRef.current) return;
    const canvasCtx = canvasRef.current.getContext('2d');
    if (!canvasCtx) return;

    canvasCtx.save();
    canvasCtx.clearRect(0, 0, canvasRef.current.width, canvasRef.current.height);
    
    if (canvasRef.current.width !== videoRef.current.videoWidth) {
      canvasRef.current.width = videoRef.current.videoWidth;
      canvasRef.current.height = videoRef.current.videoHeight;
    }

    if (results.poseLandmarks) {
      window.drawConnectors(canvasCtx, results.poseLandmarks, window.POSE_CONNECTIONS, { color: '#10b981', lineWidth: 2 });
      window.drawLandmarks(canvasCtx, results.poseLandmarks, { color: '#3b82f6', lineWidth: 1, radius: 2 });

      const xs = results.poseLandmarks.map((l: any) => l.x);
      const ys = results.poseLandmarks.map((l: any) => l.y);
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      
      const centroid = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
      const width = maxX - minX;
      const height = maxY - minY;
      const aspect = width / (height || 1);

      let newState: RoomState = 'In Room – Standing';
      
      const cx = centroid.x * canvasRef.current.width;
      const cy = centroid.y * canvasRef.current.height;
      
      if (zones.bed && cx > zones.bed.x && cx < zones.bed.x + zones.bed.width && cy > zones.bed.y && cy < zones.bed.y + zones.bed.height) {
        newState = 'In Room – On Bed';
      } else if (zones.desk && cx > zones.desk.x && cx < zones.desk.x + zones.desk.width && cy > zones.desk.y && cy < zones.desk.y + zones.desk.height) {
        newState = 'In Room – At Desk/Chair';
      } else {
        if (aspect > 1.2) {
          newState = 'In Room – On Bed';
        } else if (aspect > 0.8 && aspect <= 1.2) {
          newState = 'In Room – At Desk/Chair';
        } else {
          if (lastCentroidRef.current) {
            const dx = centroid.x - lastCentroidRef.current.x;
            const dy = centroid.y - lastCentroidRef.current.y;
            const dist = Math.sqrt(dx*dx + dy*dy);
            if (dist > 0.05) {
              newState = 'In Room – Walking';
            }
          }
        }
      }

      lastCentroidRef.current = centroid;

      if (emptyRoomTimerRef.current) {
        clearTimeout(emptyRoomTimerRef.current);
        emptyRoomTimerRef.current = null;
      }

      if (newState !== lastRoomStateRef.current) {
        setRoomState(newState);
        lastRoomStateRef.current = newState;
        addEvent(`State changed to: ${newState}`, 'state');
        publishMqtt('room_state', newState);
      }

      if (newState === 'In Room – At Desk/Chair') {
        const leftShoulder = results.poseLandmarks[11];
        const rightShoulder = results.poseLandmarks[12];
        const leftHip = results.poseLandmarks[23];
        const leftKnee = results.poseLandmarks[25];

        if (leftShoulder && rightShoulder && leftHip && leftKnee && leftShoulder.visibility > 0.5 && leftHip.visibility > 0.5) {
          const vector1 = { x: leftShoulder.x - leftHip.x, y: leftShoulder.y - leftHip.y };
          const vector2 = { x: leftKnee.x - leftHip.x, y: leftKnee.y - leftHip.y };
          
          const dot = vector1.x * vector2.x + vector1.y * vector2.y;
          const mag1 = Math.sqrt(vector1.x*vector1.x + vector1.y*vector1.y);
          const mag2 = Math.sqrt(vector2.x*vector2.x + vector2.y*vector2.y);
          
          let angle = Math.acos(dot / (mag1 * mag2)) * (180 / Math.PI);
          
          const shoulderWidth = Math.sqrt(Math.pow(leftShoulder.x - rightShoulder.x, 2) + Math.pow(leftShoulder.y - rightShoulder.y, 2));
          const torsoLength = mag1;
          const shoulderRatio = shoulderWidth / (torsoLength || 1);
          
          let newPosture: PostureStatus = 'Upright';
          if (angle < settings.slumpAngleThreshold || shoulderRatio < 0.4) {
            newPosture = 'Slumping';
          }

          if (newPosture !== lastPostureRef.current) {
            const now = Date.now();
            if (newPosture === 'Slumping' && now - slumpCooldownRef.current > 5000) {
              setPosture('Slumping');
              lastPostureRef.current = 'Slumping';
              addEvent('Posture Alert: Slumping detected', 'posture');
              publishMqtt('posture', 'slumping');
              slumpCooldownRef.current = now;
              setShowSlumpAlert(true);
            } else if (newPosture === 'Upright') {
              setPosture('Upright');
              lastPostureRef.current = 'Upright';
              publishMqtt('posture', 'upright');
              setShowSlumpAlert(false);
            }
          }
        }
      } else {
        if (lastPostureRef.current !== 'N/A') {
          setPosture('N/A');
          lastPostureRef.current = 'N/A';
          setShowSlumpAlert(false);
        }
      }

    } else {
      // Fallback: Frame Diff Motion Detection
      const currentFrameCtx = document.createElement('canvas').getContext('2d');
      if (currentFrameCtx) {
        currentFrameCtx.canvas.width = 64;
        currentFrameCtx.canvas.height = 64;
        currentFrameCtx.drawImage(videoRef.current, 0, 0, 64, 64);
        const currentData = currentFrameCtx.getImageData(0, 0, 64, 64).data;
        
        let motionScore = 0;
        if ((window as any).lastFrameData) {
          const lastData = (window as any).lastFrameData;
          for (let i = 0; i < currentData.length; i += 4) {
            const diff = Math.abs(currentData[i] - lastData[i]) + Math.abs(currentData[i+1] - lastData[i+1]) + Math.abs(currentData[i+2] - lastData[i+2]);
            if (diff > 50) motionScore++;
          }
        }
        (window as any).lastFrameData = currentData;

        if (motionScore > 100) { // Motion detected
          if (emptyRoomTimerRef.current) {
            clearTimeout(emptyRoomTimerRef.current);
            emptyRoomTimerRef.current = null;
          }
          if (lastRoomStateRef.current === 'Room Empty' || lastRoomStateRef.current === 'Left Room') {
            const newState = 'In Room – Standing'; // generic fallback state
            setRoomState(newState);
            lastRoomStateRef.current = newState;
            addEvent(`State changed to: ${newState} (Motion Fallback)`, 'state');
            publishMqtt('room_state', newState);
          }
        } else {
          // No motion and no pose
          if (!emptyRoomTimerRef.current && lastRoomStateRef.current !== 'Room Empty' && lastRoomStateRef.current !== 'Left Room') {
            emptyRoomTimerRef.current = window.setTimeout(() => {
              const newState = lastRoomStateRef.current === 'Room Empty' ? 'Room Empty' : 'Left Room';
              setRoomState(newState);
              lastRoomStateRef.current = newState;
              addEvent(`State changed to: ${newState}`, 'state');
              publishMqtt('room_state', newState);
              
              setPosture('N/A');
              lastPostureRef.current = 'N/A';
              setShowSlumpAlert(false);
              setFaceStatus('No Face');
              lastFaceStatusRef.current = 'No Face';
              setPersonCount(0);
              lastPersonCountRef.current = 0;
            }, 3000);
          }
        }
      }
    }

    if (zones.desk) {
      canvasCtx.strokeStyle = 'rgba(59, 130, 246, 0.5)';
      canvasCtx.lineWidth = 2;
      canvasCtx.strokeRect(zones.desk.x, zones.desk.y, zones.desk.width, zones.desk.height);
      canvasCtx.fillStyle = 'rgba(59, 130, 246, 0.5)';
      canvasCtx.fillText('Desk Zone', zones.desk.x + 5, zones.desk.y + 15);
    }
    if (zones.bed) {
      canvasCtx.strokeStyle = 'rgba(16, 185, 129, 0.5)';
      canvasCtx.lineWidth = 2;
      canvasCtx.strokeRect(zones.bed.x, zones.bed.y, zones.bed.width, zones.bed.height);
      canvasCtx.fillStyle = 'rgba(16, 185, 129, 0.5)';
      canvasCtx.fillText('Bed Zone', zones.bed.x + 5, zones.bed.y + 15);
    }

    canvasCtx.restore();
  }, [zones, settings.slumpAngleThreshold, addEvent, publishMqtt]);

  const detectFaces = useCallback(async () => {
    if (!videoRef.current || !canvasRef.current) return;
    
    const detections = await window.faceapi.detectAllFaces(videoRef.current).withFaceLandmarks().withFaceDescriptors();
    
    const canvasCtx = canvasRef.current.getContext('2d');
    if (canvasCtx && detections.length > 0) {
      const dims = window.faceapi.matchDimensions(canvasRef.current, videoRef.current, true);
      const resizedDetections = window.faceapi.resizeResults(detections, dims);
      
      let newFaceStatus: FaceStatus = 'Unknown Person';
      let ownerDetected = false;
      
      resizedDetections.forEach((d: any) => {
        const box = d.detection.box;
        let label = 'Unknown';
        let color = '#ef4444'; // red
        
        if (ownerDescriptorRef.current) {
          const distance = window.faceapi.euclideanDistance(d.descriptor, ownerDescriptorRef.current);
          if (distance < settings.faceMatchDistance) {
            label = 'Owner';
            color = '#10b981'; // green
            ownerDetected = true;
          }
        }
        
        canvasCtx.strokeStyle = color;
        canvasCtx.lineWidth = 2;
        canvasCtx.strokeRect(box.x, box.y, box.width, box.height);
        canvasCtx.fillStyle = color;
        canvasCtx.font = '14px sans-serif';
        canvasCtx.fillText(label, box.x, box.y - 5);
      });

      newFaceStatus = ownerDetected ? 'Owner' : 'Unknown Person';

      if (newFaceStatus !== lastFaceStatusRef.current) {
        setFaceStatus(newFaceStatus);
        lastFaceStatusRef.current = newFaceStatus;
        addEvent(`Face detected: ${newFaceStatus}`, 'face');
        publishMqtt('face_status', newFaceStatus);
      }
    } else if (lastRoomStateRef.current !== 'Room Empty' && lastRoomStateRef.current !== 'Left Room') {
      if (lastFaceStatusRef.current !== 'Person – Face Not Visible') {
        setFaceStatus('Person – Face Not Visible');
        lastFaceStatusRef.current = 'Person – Face Not Visible';
        publishMqtt('face_status', 'no_face');
      }
    }
  }, [settings.faceMatchDistance, addEvent, publishMqtt]);

  const detectMultiplePeople = useCallback(async () => {
    if (!videoRef.current || !objectDetectorRef.current) return;
    const predictions = await objectDetectorRef.current.detect(videoRef.current);
    const people = predictions.filter((p: any) => p.class === 'person');
    
    if (people.length !== lastPersonCountRef.current) {
      setPersonCount(people.length);
      lastPersonCountRef.current = people.length;
      publishMqtt('person_count', people.length);
      
      if (people.length > 1) {
        addEvent(`Multiple people detected (${people.length})`, 'multi-person');
      }
    }
  }, [addEvent, publishMqtt]);


  // --- INIT ---
  useEffect(() => {
    const init = async () => {
      try {
        // Request permissions first to enumerate devices
        await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
        const allDevices = await navigator.mediaDevices.enumerateDevices();
        const cameras = allDevices.filter(d => d.kind === 'videoinput');
        const mics = allDevices.filter(d => d.kind === 'audioinput');
        
        setDevices({ cameras, mics });
        if (cameras.length > 0) setSelectedCamera(cameras[0].deviceId);
        if (mics.length > 0) setSelectedMic(mics[0].deviceId);

        // Load Models
        addEvent('Loading AI Models...', 'system');
        
        // face-api
        await window.faceapi.nets.ssdMobilenetv1.loadFromUri('https://cdn.jsdelivr.net/npm/@vladmandic/face-api/model/');
        await window.faceapi.nets.faceLandmark68Net.loadFromUri('https://cdn.jsdelivr.net/npm/@vladmandic/face-api/model/');
        await window.faceapi.nets.faceRecognitionNet.loadFromUri('https://cdn.jsdelivr.net/npm/@vladmandic/face-api/model/');
        
        // COCO-SSD
        objectDetectorRef.current = await window.cocoSsd.load();
        
        // Load Owner Profile
        const savedProfile = localStorage.getItem('owner_profile');
        if (savedProfile) {
          ownerDescriptorRef.current = new Float32Array(JSON.parse(savedProfile));
        }

        setModelsLoaded(true);
        addEvent('Models loaded successfully', 'system');
      } catch (err) {
        console.error(err);
        addEvent('Error initializing devices or models', 'system');
      }
    };
    init();

    // Init Chart
    if (chartCanvasRef.current) {
      chartRef.current = new window.Chart(chartCanvasRef.current, {
        type: 'line',
        data: {
          labels: Array(60).fill(''),
          datasets: [{
            label: 'KPM',
            data: Array(60).fill(0),
            borderColor: '#10b981',
            backgroundColor: 'rgba(16, 185, 129, 0.1)',
            borderWidth: 2,
            fill: true,
            tension: 0.4,
            pointRadius: 0
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          scales: {
            x: { display: false },
            y: { display: true, min: 0, max: 200, grid: { color: '#27272a' } }
          },
          plugins: { legend: { display: false } }
        }
      });
    }

    // Init MQTT
    try {
      mqttClientRef.current = window.mqtt.connect(settings.mqttUrl, {
        username: settings.mqttUser || undefined,
        password: settings.mqttPass || undefined,
        reconnectPeriod: 5000,
      });

      mqttClientRef.current.on('connect', () => {
        setMqttStatus('Connected');
        addEvent('MQTT Connected', 'system');
      });

      mqttClientRef.current.on('error', (err: any) => {
        console.error('MQTT Error', err);
        setMqttStatus('Error');
      });

      mqttClientRef.current.on('offline', () => {
        setMqttStatus('Disconnected');
      });
    } catch (err) {
      console.error('MQTT Init Error', err);
      setMqttStatus('Error');
    }

    return () => {
      if (mqttClientRef.current) mqttClientRef.current.end();
      if (chartRef.current) chartRef.current.destroy();
    };
  }, []);

  // --- CAMERA & ML LOOP ---
  useEffect(() => {
    if (!modelsLoaded || !selectedCamera || !videoRef.current || !canvasRef.current) return;

    let isRunning = true;
    let camera: any = null;

    const startCamera = async () => {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach(t => t.stop());
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { deviceId: selectedCamera, width: 1280, height: 720 }
        });
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play();
        }

        // Init MediaPipe Pose
        const pose = new window.Pose({
          locateFile: (file: string) => `https://cdn.jsdelivr.net/npm/@mediapipe/pose/${file}`
        });

        pose.setOptions({
          modelComplexity: 1,
          smoothLandmarks: true,
          enableSegmentation: false,
          smoothSegmentation: false,
          minDetectionConfidence: 0.5,
          minTrackingConfidence: 0.5
        });

        pose.onResults(onPoseResults);
        poseRef.current = pose;

        camera = new window.Camera(videoRef.current, {
          onFrame: async () => {
            if (!isRunning) return;
            await pose.send({ image: videoRef.current });
            await detectFaces();
            await detectMultiplePeople();
          },
          width: 1280,
          height: 720
        });
        camera.start();
      } catch (err) {
        console.error('Camera error', err);
        addEvent('Failed to start camera', 'system');
      }
    };

    startCamera();

    return () => {
      isRunning = false;
      if (camera) camera.stop();
      if (poseRef.current) poseRef.current.close();
    };
  }, [selectedCamera, modelsLoaded]);

  // --- AUDIO LOOP ---
  useEffect(() => {
    if (!selectedMic) return;

    let audioCtx: AudioContext;
    let analyser: AnalyserNode;
    let source: MediaStreamAudioSourceNode;
    let reqId: number;

    const startAudio = async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { deviceId: selectedMic, echoCancellation: false, noiseSuppression: false, autoGainControl: false }
        });
        
        audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 44100 });
        audioContextRef.current = audioCtx;
        
        source = audioCtx.createMediaStreamSource(stream);
        
        // High-pass filter to isolate clicks (~1kHz)
        const biquadFilter = audioCtx.createBiquadFilter();
        biquadFilter.type = "highpass";
        biquadFilter.frequency.value = 1000;
        
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 2048;
        
        source.connect(biquadFilter);
        biquadFilter.connect(analyser);

        const bufferLength = analyser.frequencyBinCount;
        const dataArray = new Float32Array(bufferLength);
        
        let lastPeakTime = 0;

        const detectKeystrokes = () => {
          analyser.getFloatTimeDomainData(dataArray);
          
          let maxVal = 0;
          for (let i = 0; i < bufferLength; i++) {
            if (Math.abs(dataArray[i]) > maxVal) {
              maxVal = Math.abs(dataArray[i]);
            }
          }

          const now = Date.now();
          // Threshold from settings, debounce 50ms
          if (maxVal > settings.keystrokeSensitivity && now - lastPeakTime > 50) {
            keystrokesRef.current.push(now);
            lastPeakTime = now;
          }

          reqId = requestAnimationFrame(detectKeystrokes);
        };

        detectKeystrokes();
      } catch (err) {
        console.error('Audio error', err);
        addEvent('Failed to start microphone', 'system');
      }
    };

    startAudio();

    return () => {
      if (reqId) cancelAnimationFrame(reqId);
      if (audioCtx) audioCtx.close();
    };
  }, [selectedMic, settings.keystrokeSensitivity]);

  // --- KPM & CHART UPDATER ---
  useEffect(() => {
    const interval = setInterval(() => {
      const now = Date.now();
      // Keep keystrokes from last 10 seconds
      keystrokesRef.current = keystrokesRef.current.filter(t => now - t < 10000);
      
      // Calculate KPM (extrapolate 10s to 60s)
      const currentKpm = keystrokesRef.current.length * 6;
      setKpm(currentKpm);
      
      let intensity: WorkIntensity = 'Idle';
      if (currentKpm > 80) intensity = 'Deep Work / High Intensity';
      else if (currentKpm > 40) intensity = 'Moderate Work';
      else if (currentKpm > 10) intensity = 'Light Work';
      
      setWorkIntensity(intensity);

      // Update Chart
      kpmHistoryRef.current.push(currentKpm);
      if (kpmHistoryRef.current.length > 60) kpmHistoryRef.current.shift();
      
      if (chartRef.current) {
        chartRef.current.data.datasets[0].data = [...kpmHistoryRef.current];
        chartRef.current.update();
      }
    }, 1000);

    return () => clearInterval(interval);
  }, []);

  // --- RENDER ---
  return (
    <div className="min-h-screen flex flex-col bg-zinc-950 text-zinc-100 font-sans">
      {/* TOP BAR */}
      <header className="h-16 border-b border-zinc-800 flex items-center justify-between px-6 bg-zinc-900/50">
        <div className="flex items-center gap-3">
          <Activity className="text-emerald-500" />
          <h1 className="font-semibold text-lg tracking-tight">Room Tracker</h1>
        </div>
        
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2 text-sm">
            <CameraIcon size={16} className="text-zinc-400" />
            <select 
              className="bg-zinc-800 border border-zinc-700 rounded px-2 py-1 outline-none focus:border-emerald-500"
              value={selectedCamera}
              onChange={e => setSelectedCamera(e.target.value)}
            >
              {devices.cameras.map(c => <option key={c.deviceId} value={c.deviceId}>{c.label || 'Camera'}</option>)}
            </select>
          </div>
          
          <div className="flex items-center gap-2 text-sm">
            <Mic size={16} className="text-zinc-400" />
            <select 
              className="bg-zinc-800 border border-zinc-700 rounded px-2 py-1 outline-none focus:border-emerald-500"
              value={selectedMic}
              onChange={e => setSelectedMic(e.target.value)}
            >
              {devices.mics.map(m => <option key={m.deviceId} value={m.deviceId}>{m.label || 'Microphone'}</option>)}
            </select>
          </div>

          <div className="h-6 w-px bg-zinc-700 mx-2"></div>

          <button onClick={() => setIsEnrollmentOpen(true)} className="flex items-center gap-2 px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 rounded text-sm transition-colors">
            <UserCheck size={16} /> Enroll Face
          </button>
          <button onClick={() => setIsCalibrationOpen(true)} className="flex items-center gap-2 px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 rounded text-sm transition-colors">
            <Crosshair size={16} /> Calibrate Zones
          </button>
          <button onClick={() => setIsSettingsOpen(true)} className="p-1.5 text-zinc-400 hover:text-white transition-colors">
            <SettingsIcon size={20} />
          </button>
        </div>
      </header>

      {/* MAIN CONTENT */}
      <main className="flex-1 flex overflow-hidden">
        {/* LEFT PANEL - VIDEO */}
        <div className="flex-1 p-6 flex flex-col relative border-r border-zinc-800">
          <div className="relative flex-1 bg-black rounded-xl overflow-hidden shadow-2xl border border-zinc-800/50 flex items-center justify-center">
            {!modelsLoaded && <div className="absolute inset-0 flex items-center justify-center bg-zinc-900/80 z-20">Loading Models...</div>}
            <video ref={videoRef} className="absolute inset-0 w-full h-full object-contain opacity-0" playsInline muted />
            <canvas ref={canvasRef} className="absolute inset-0 w-full h-full object-contain z-10" />
            
            {/* OVERLAYS */}
            <div className="absolute top-4 left-4 z-20 flex flex-col gap-2">
              <div className="px-4 py-2 bg-black/60 backdrop-blur rounded-lg border border-white/10 shadow-lg">
                <div className="text-xs text-zinc-400 uppercase tracking-wider mb-1">Room State</div>
                <div className="text-2xl font-bold text-white">{roomState}</div>
              </div>
              {personCount > 1 && (
                <div className="px-4 py-2 bg-red-500/80 backdrop-blur rounded-lg border border-red-400 shadow-lg animate-pulse">
                  <div className="text-sm font-bold text-white flex items-center gap-2">
                    <Users size={16} /> MULTIPLE PEOPLE ({personCount})
                  </div>
                </div>
              )}
              {showSlumpAlert && (
                <div className="px-4 py-2 bg-amber-500/80 backdrop-blur rounded-lg border border-amber-400 shadow-lg animate-pulse">
                  <div className="text-sm font-bold text-white flex items-center gap-2">
                    ⚠️ Posture Alert — You're Slumping
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* RIGHT PANEL - DASHBOARD */}
        <div className="w-96 bg-zinc-900/30 p-6 flex flex-col gap-6 overflow-y-auto">
          <h2 className="text-lg font-semibold tracking-tight">Live Metrics</h2>
          
          <div className="grid grid-cols-2 gap-4">
            <MetricCard title="Person Count" value={personCount} icon={<Users size={18} />} />
            <MetricCard title="Face Status" value={faceStatus} icon={<UserCheck size={18} />} color={faceStatus === 'Owner' ? 'text-emerald-400' : faceStatus === 'Unknown Person' ? 'text-red-400' : 'text-zinc-400'} />
            <MetricCard title="Posture" value={posture} icon={<Activity size={18} />} color={posture === 'Slumping' ? 'text-amber-400' : 'text-emerald-400'} />
            <MetricCard title="Work Intensity" value={workIntensity} icon={<BarChart2 size={18} />} />
          </div>

          <div className="bg-zinc-900 rounded-xl p-4 border border-zinc-800">
            <div className="flex items-center justify-between mb-4">
              <div className="text-sm text-zinc-400 uppercase tracking-wider">Typing Speed</div>
              <div className="text-xl font-mono">{kpm} <span className="text-xs text-zinc-500">KPM</span></div>
            </div>
            <div className="h-32 w-full">
              <canvas ref={chartCanvasRef}></canvas>
            </div>
          </div>

          <div className="bg-zinc-900 rounded-xl p-4 border border-zinc-800">
            <div className="text-sm text-zinc-400 uppercase tracking-wider mb-2">MQTT Status</div>
            <div className="flex items-center gap-2">
              <div className={`w-2.5 h-2.5 rounded-full ${mqttStatus === 'Connected' ? 'bg-emerald-500' : mqttStatus === 'Error' ? 'bg-red-500' : 'bg-zinc-500'}`}></div>
              <span className="text-sm">{mqttStatus}</span>
            </div>
          </div>
        </div>
      </main>

      {/* MODALS */}
      <SettingsModal isOpen={isSettingsOpen} onClose={() => setIsSettingsOpen(false)} settings={settings} setSettings={setSettings} />
      <EnrollmentModal isOpen={isEnrollmentOpen} onClose={() => setIsEnrollmentOpen(false)} videoRef={videoRef} ownerDescriptorRef={ownerDescriptorRef} addEvent={addEvent} />
      <CalibrationModal isOpen={isCalibrationOpen} onClose={() => setIsCalibrationOpen(false)} videoRef={videoRef} zones={zones} setZones={setZones} />
    </div>
  );
}

function MetricCard({ title, value, icon, color = 'text-white' }: { title: string, value: any, icon: React.ReactNode, color?: string }) {
  return (
    <div className="bg-zinc-900 rounded-xl p-4 border border-zinc-800 flex flex-col gap-2">
      <div className="flex items-center gap-2 text-zinc-400 text-xs uppercase tracking-wider">
        {icon} {title}
      </div>
      <div className={`text-lg font-semibold ${color} truncate`}>
        {value}
      </div>
    </div>
  );
}

function SettingsModal({ isOpen, onClose, settings, setSettings }: any) {
  if (!isOpen) return null;

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value, type } = e.target;
    const newSettings = { ...settings, [name]: type === 'number' || type === 'range' ? Number(value) : value };
    setSettings(newSettings);
    localStorage.setItem('tracker_settings', JSON.stringify(newSettings));
  };

  return (
    <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4">
      <div className="bg-zinc-900 border border-zinc-800 rounded-xl p-6 w-full max-w-md shadow-2xl">
        <h2 className="text-xl font-semibold mb-6">Settings</h2>
        
        <div className="space-y-4">
          <div>
            <label className="block text-sm text-zinc-400 mb-1">Slump Angle Threshold: {settings.slumpAngleThreshold}°</label>
            <input type="range" name="slumpAngleThreshold" min="100" max="180" value={settings.slumpAngleThreshold} onChange={handleChange} className="w-full" />
          </div>
          
          <div>
            <label className="block text-sm text-zinc-400 mb-1">Keystroke Sensitivity: {settings.keystrokeSensitivity}</label>
            <input type="range" name="keystrokeSensitivity" min="0.01" max="0.2" step="0.01" value={settings.keystrokeSensitivity} onChange={handleChange} className="w-full" />
          </div>

          <div>
            <label className="block text-sm text-zinc-400 mb-1">Face Match Distance: {settings.faceMatchDistance}</label>
            <input type="range" name="faceMatchDistance" min="0.3" max="0.8" step="0.05" value={settings.faceMatchDistance} onChange={handleChange} className="w-full" />
          </div>

          <div className="pt-4 border-t border-zinc-800">
            <h3 className="text-sm font-semibold mb-3">MQTT Configuration</h3>
            <div className="space-y-3">
              <input type="text" name="mqttUrl" value={settings.mqttUrl} onChange={handleChange} placeholder="WebSocket URL (ws://...)" className="w-full bg-zinc-950 border border-zinc-800 rounded px-3 py-2 text-sm outline-none focus:border-emerald-500" />
              <input type="text" name="mqttTopic" value={settings.mqttTopic} onChange={handleChange} placeholder="Base Topic" className="w-full bg-zinc-950 border border-zinc-800 rounded px-3 py-2 text-sm outline-none focus:border-emerald-500" />
              <div className="flex gap-3">
                <input type="text" name="mqttUser" value={settings.mqttUser} onChange={handleChange} placeholder="Username (optional)" className="w-full bg-zinc-950 border border-zinc-800 rounded px-3 py-2 text-sm outline-none focus:border-emerald-500" />
                <input type="password" name="mqttPass" value={settings.mqttPass} onChange={handleChange} placeholder="Password (optional)" className="w-full bg-zinc-950 border border-zinc-800 rounded px-3 py-2 text-sm outline-none focus:border-emerald-500" />
              </div>
            </div>
          </div>
        </div>

        <div className="mt-8 flex justify-end">
          <button onClick={onClose} className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 rounded text-sm font-medium transition-colors">Done</button>
        </div>
      </div>
    </div>
  );
}

function EnrollmentModal({ isOpen, onClose, videoRef, ownerDescriptorRef, addEvent }: any) {
  const [step, setStep] = useState(0);
  const [status, setStatus] = useState('Ready to enroll');

  if (!isOpen) return null;

  const enroll = async () => {
    if (!videoRef.current) return;
    setStatus('Capturing...');
    const descriptors: Float32Array[] = [];
    
    for (let i = 0; i < 5; i++) {
      setStep(i + 1);
      const detection = await window.faceapi.detectSingleFace(videoRef.current).withFaceLandmarks().withFaceDescriptor();
      if (detection) {
        descriptors.push(detection.descriptor);
      } else {
        setStatus('No face detected. Try again.');
        return;
      }
      await new Promise(r => setTimeout(r, 500));
    }

    const avgDescriptor = new Float32Array(128);
    for (let i = 0; i < 128; i++) {
      let sum = 0;
      for (let j = 0; j < descriptors.length; j++) {
        sum += descriptors[j][i];
      }
      avgDescriptor[i] = sum / descriptors.length;
    }

    ownerDescriptorRef.current = avgDescriptor;
    localStorage.setItem('owner_profile', JSON.stringify(Array.from(avgDescriptor)));
    setStatus('Enrollment successful!');
    addEvent('Face enrolled successfully', 'system');
    setTimeout(() => { setStep(0); setStatus('Ready to enroll'); onClose(); }, 1500);
  };

  const clearProfile = () => {
    ownerDescriptorRef.current = null;
    localStorage.removeItem('owner_profile');
    setStatus('Profile cleared');
    addEvent('Face profile cleared', 'system');
  };

  return (
    <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4">
      <div className="bg-zinc-900 border border-zinc-800 rounded-xl p-6 w-full max-w-sm shadow-2xl text-center">
        <UserCheck size={48} className="mx-auto text-emerald-500 mb-4" />
        <h2 className="text-xl font-semibold mb-2">Face Enrollment</h2>
        <p className="text-sm text-zinc-400 mb-6">Look at the camera. We will capture 5 samples to recognize you.</p>
        
        <div className="mb-6">
          <div className="text-lg font-medium text-emerald-400 mb-2">{status}</div>
          {step > 0 && <div className="text-sm text-zinc-500">Sample {step} / 5</div>}
        </div>

        <div className="flex flex-col gap-3">
          <button onClick={enroll} className="w-full py-2 bg-emerald-600 hover:bg-emerald-500 rounded font-medium transition-colors">Start Capture</button>
          <button onClick={clearProfile} className="w-full py-2 bg-zinc-800 hover:bg-red-500/20 hover:text-red-400 rounded font-medium transition-colors">Delete Profile</button>
          <button onClick={onClose} className="w-full py-2 text-zinc-400 hover:text-white transition-colors">Cancel</button>
        </div>
      </div>
    </div>
  );
}

function CalibrationModal({ isOpen, onClose, videoRef, zones, setZones }: any) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [drawingZone, setDrawingZone] = useState<'desk' | 'bed' | null>(null);
  const [startPos, setStartPos] = useState<{x: number, y: number} | null>(null);
  const [currentRect, setCurrentRect] = useState<{x: number, y: number, width: number, height: number} | null>(null);

  useEffect(() => {
    if (!isOpen || !canvasRef.current || !videoRef.current) return;
    const ctx = canvasRef.current.getContext('2d');
    if (!ctx) return;

    const draw = () => {
      ctx.clearRect(0, 0, canvasRef.current!.width, canvasRef.current!.height);
      ctx.drawImage(videoRef.current!, 0, 0, canvasRef.current!.width, canvasRef.current!.height);
      
      const drawRect = (rect: any, color: string, label: string) => {
        if (!rect) return;
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);
        ctx.fillStyle = color;
        ctx.fillText(label, rect.x + 5, rect.y + 15);
      };

      drawRect(zones.desk, 'rgba(59, 130, 246, 0.8)', 'Desk');
      drawRect(zones.bed, 'rgba(16, 185, 129, 0.8)', 'Bed');

      if (currentRect && drawingZone) {
        drawRect(currentRect, drawingZone === 'desk' ? 'rgba(59, 130, 246, 0.8)' : 'rgba(16, 185, 129, 0.8)', drawingZone === 'desk' ? 'Drawing Desk...' : 'Drawing Bed...');
      }

      if (isOpen) requestAnimationFrame(draw);
    };
    draw();
  }, [isOpen, zones, currentRect, drawingZone]);

  if (!isOpen) return null;

  const handleMouseDown = (e: React.MouseEvent) => {
    if (!drawingZone || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const scaleX = canvasRef.current.width / rect.width;
    const scaleY = canvasRef.current.height / rect.height;
    setStartPos({ x: (e.clientX - rect.left) * scaleX, y: (e.clientY - rect.top) * scaleY });
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!drawingZone || !startPos || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const scaleX = canvasRef.current.width / rect.width;
    const scaleY = canvasRef.current.height / rect.height;
    const currentX = (e.clientX - rect.left) * scaleX;
    const currentY = (e.clientY - rect.top) * scaleY;
    
    setCurrentRect({
      x: Math.min(startPos.x, currentX),
      y: Math.min(startPos.y, currentY),
      width: Math.abs(currentX - startPos.x),
      height: Math.abs(currentY - startPos.y)
    });
  };

  const handleMouseUp = () => {
    if (!drawingZone || !currentRect) return;
    const newZones = { ...zones, [drawingZone]: currentRect };
    setZones(newZones);
    localStorage.setItem('tracker_zones', JSON.stringify(newZones));
    setStartPos(null);
    setCurrentRect(null);
    setDrawingZone(null);
  };

  return (
    <div className="fixed inset-0 bg-black/90 z-50 flex flex-col items-center justify-center p-4">
      <div className="bg-zinc-900 border border-zinc-800 rounded-xl p-4 w-full max-w-4xl flex flex-col gap-4">
        <div className="flex items-center justify-between">
          <h2 className="text-xl font-semibold">Calibrate Zones</h2>
          <div className="flex gap-2">
            <button onClick={() => setDrawingZone('desk')} className={`px-3 py-1.5 rounded text-sm font-medium transition-colors ${drawingZone === 'desk' ? 'bg-blue-600 text-white' : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'}`}>Draw Desk Zone</button>
            <button onClick={() => setDrawingZone('bed')} className={`px-3 py-1.5 rounded text-sm font-medium transition-colors ${drawingZone === 'bed' ? 'bg-emerald-600 text-white' : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'}`}>Draw Bed Zone</button>
            <button onClick={() => { setZones({desk: null, bed: null}); localStorage.removeItem('tracker_zones'); }} className="px-3 py-1.5 bg-red-500/20 text-red-400 hover:bg-red-500/30 rounded text-sm font-medium transition-colors">Clear All</button>
          </div>
        </div>
        
        <div className="relative w-full aspect-video bg-black rounded overflow-hidden cursor-crosshair">
          <canvas 
            ref={canvasRef} 
            width={1280} 
            height={720} 
            className="w-full h-full object-contain"
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            onMouseLeave={handleMouseUp}
          />
        </div>

        <div className="flex justify-end">
          <button onClick={onClose} className="px-4 py-2 bg-zinc-100 text-black hover:bg-white rounded font-medium transition-colors">Done</button>
        </div>
      </div>
    </div>
  );
}

