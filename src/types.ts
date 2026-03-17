declare global {
  interface Window {
    Pose: any;
    Camera: any;
    drawConnectors: any;
    drawLandmarks: any;
    POSE_CONNECTIONS: any;
    faceapi: any;
    cocoSsd: any;
    mqtt: any;
    Chart: any;
  }
}

export type RoomState = "In Room – On Bed" | "In Room – At Desk/Chair" | "In Room – Standing" | "In Room – Walking" | "Room Empty" | "Left Room";
export type FaceStatus = "Owner" | "Unknown Person" | "Person – Face Not Visible" | "No Face";
export type PostureStatus = "Upright" | "Slumping" | "N/A";
export type WorkIntensity = "Idle" | "Light Work" | "Moderate Work" | "Deep Work / High Intensity";

export interface AppEvent {
  id: string;
  timestamp: string;
  message: string;
  type: "state" | "posture" | "face" | "system" | "multi-person";
}

export interface Settings {
  slumpAngleThreshold: number;
  keystrokeSensitivity: number;
  faceMatchDistance: number;
  mqttUrl: string;
  mqttUser: string;
  mqttPass: string;
  mqttTopic: string;
}

export interface Zones {
  desk: { x: number; y: number; width: number; height: number } | null;
  bed: { x: number; y: number; width: number; height: number } | null;
}
