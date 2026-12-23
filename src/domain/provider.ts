import type {
  CommandResult,
  DeviceCommand,
  DeviceIdentity,
  NormalizedDeviceSnapshot,
  NormalizedEvent,
  ProviderHealthStatus,
  RoutineSummary,
  SceneSummary
} from './models.js';

export type ProviderEventSink = {
  ingestEvent(event: NormalizedEvent): void;
  ingestSnapshot(snapshot: NormalizedDeviceSnapshot): void;
};

/**
 * Standard IoTProvider contract (SPEC 4.3).
 * All providers (Philio, future MqttProvider, etc.) implement this interface cleanly.
 */
export interface IoTProvider {
  readonly id: string;
  readonly homeId: string;

  setEventSink?(sink: ProviderEventSink): void;
  start(): Promise<void>;
  dispose(): Promise<void>;

  syncDevices(): Promise<NormalizedDeviceSnapshot[]>;
  refreshDeviceState?(device: DeviceIdentity): Promise<NormalizedDeviceSnapshot | null>;
  executeCommand(command: DeviceCommand): Promise<CommandResult>;
  listScenes?(): Promise<SceneSummary[]>;
  listRoutines?(): Promise<RoutineSummary[]>;
  getHealth(): ProviderHealthStatus;
}

/**
 * Central registry managing IoTProvider instances without hardcoded provider conditionals.
 */
export class ProviderRegistry {
  private readonly providers = new Map<string, IoTProvider>();

  register(provider: IoTProvider): void {
    if (this.providers.has(provider.id)) {
      throw new Error(`Provider already registered: ${provider.id}`);
    }
    this.providers.set(provider.id, provider);
  }

  get(id: string): IoTProvider | undefined {
    return this.providers.get(id);
  }

  list(): IoTProvider[] {
    return Array.from(this.providers.values());
  }

  getByHomeId(homeId: string): IoTProvider[] {
    return this.list().filter((p) => p.homeId === homeId);
  }

  async startAll(): Promise<void> {
    for (const provider of this.providers.values()) {
      await provider.start();
    }
  }

  async disposeAll(): Promise<void> {
    for (const provider of this.providers.values()) {
      await provider.dispose();
    }
  }

  getHealthAll(): ProviderHealthStatus[] {
    return this.list().map((p) => p.getHealth());
  }
}
