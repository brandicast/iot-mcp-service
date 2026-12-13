import type {
  AuthPrincipal,
  CommandResult,
  DeviceCommand,
  DeviceIdentity,
  DeviceRecord
} from '../domain/models.js';
import type { ProviderRegistry } from '../domain/provider.js';
import { ConflictError, NotFoundError, ProviderError, ValidationError } from '../shared/errors.js';
import type { Logger } from '../shared/logger.js';
import type { AuditRepository } from '../storage/audit-repo.js';
import type { DeviceRepository } from '../storage/device-repo.js';
import type { IngestionService } from './ingestion-service.js';

export interface CommandServiceDeps {
  deviceRepo: DeviceRepository;
  auditRepo: AuditRepository;
  providerRegistry: ProviderRegistry;
  ingestionService: IngestionService;
  logger: Logger;
}

export class CommandService {
  private readonly deviceRepo: DeviceRepository;
  private readonly auditRepo: AuditRepository;
  private readonly providerRegistry: ProviderRegistry;
  private readonly ingestionService: IngestionService;
  private readonly logger: Logger;

  constructor(deps: CommandServiceDeps) {
    this.deviceRepo = deps.deviceRepo;
    this.auditRepo = deps.auditRepo;
    this.providerRegistry = deps.providerRegistry;
    this.ingestionService = deps.ingestionService;
    this.logger = deps.logger;
  }

  async controlSwitch(params: {
    deviceQuery: string;
    state: 'on' | 'off';
    channelId?: string;
    principal: AuthPrincipal;
  }): Promise<{ device: DeviceRecord; result: CommandResult }> {
    const device = this.resolveSingleDevice(params.deviceQuery);
    const channelId = this.pickChannelId(device, params.channelId, ['switch', 'dimmer']);
    const command: DeviceCommand = {
      kind: 'switch',
      device: toIdentity(device),
      channelId,
      state: params.state
    };
    const result = await this.dispatchDeviceCommand(device, command, params.principal);
    return { device, result };
  }

  async setDimmer(params: {
    deviceQuery: string;
    level: number;
    channelId?: string;
    principal: AuthPrincipal;
  }): Promise<{ device: DeviceRecord; result: CommandResult }> {
    const level = Math.round(params.level);
    if (!Number.isFinite(level) || level < 0 || level > 100) {
      throw new ValidationError('Dimmer level must be between 0 and 100');
    }
    const device = this.resolveSingleDevice(params.deviceQuery);
    const channelId = this.pickChannelId(device, params.channelId, ['dimmer', 'switch']);
    const command: DeviceCommand = {
      kind: 'dimmer',
      device: toIdentity(device),
      channelId,
      level
    };
    const result = await this.dispatchDeviceCommand(device, command, params.principal);
    return { device, result };
  }

  async refreshDeviceState(params: {
    deviceQuery: string;
    channelId?: string;
    principal: AuthPrincipal;
  }): Promise<{ device: DeviceRecord; result: CommandResult }> {
    const device = this.resolveSingleDevice(params.deviceQuery);

    if (device.powerSource === 'battery') {
      const rejected: CommandResult = {
        status: 'rejected',
        message:
          'Battery-powered sleeping devices cannot be polled actively via getswitch/getsensorval. Wait for next device wakeup event (5010).'
      };
      this.writeAudit(params.principal, device.deviceId, 'refresh_state', { channelId: params.channelId }, rejected);
      return { device, result: rejected };
    }

    const command: DeviceCommand = {
      kind: 'refresh_state',
      device: toIdentity(device),
      channelId: params.channelId
    };
    const result = await this.dispatchDeviceCommand(device, command, params.principal);
    return { device, result };
  }

  async setDeviceConfig(params: {
    deviceQuery: string;
    paramKey: string;
    value: string | number;
    size: number;
    principal: AuthPrincipal;
  }): Promise<{ device: DeviceRecord; result: CommandResult }> {
    if (!params.paramKey.trim()) {
      throw new ValidationError('param_key is required');
    }
    if (![1, 2, 4].includes(params.size)) {
      throw new ValidationError('Z-Wave config parameter size must be 1, 2, or 4 bytes');
    }
    const device = this.resolveSingleDevice(params.deviceQuery);
    const command: DeviceCommand = {
      kind: 'set_config',
      device: toIdentity(device),
      paramKey: params.paramKey.trim(),
      value: params.value,
      size: params.size
    };
    const result = await this.dispatchDeviceCommand(device, command, params.principal);
    return { device, result };
  }

  async triggerScene(params: {
    homeId?: string;
    sceneTitle: string;
    principal: AuthPrincipal;
  }): Promise<CommandResult> {
    const title = params.sceneTitle.trim();
    if (!title) {
      throw new ValidationError('scene_title is required');
    }

    const candidates = params.homeId
      ? this.providerRegistry.getByHomeId(params.homeId)
      : this.providerRegistry.list();

    if (candidates.length === 0) {
      throw new NotFoundError(`No provider found for home: ${params.homeId ?? 'default'}`);
    }

    const provider = candidates[0]!;
    const command: DeviceCommand = {
      kind: 'trigger_scene',
      homeId: provider.homeId,
      sceneTitle: title
    };

    try {
      const result = await provider.executeCommand(command);
      this.writeAudit(params.principal, null, 'trigger_scene', { homeId: provider.homeId, sceneTitle: title }, result);
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const errResult: CommandResult = { status: 'error', message };
      this.writeAudit(params.principal, null, 'trigger_scene', { homeId: provider.homeId, sceneTitle: title }, errResult);
      throw err;
    }
  }

  async executeDashboardCommand(
    deviceId: string,
    payload:
      | { action: 'switch'; state: 'on' | 'off'; channelId?: string }
      | { action: 'dimmer'; level: number; channelId?: string }
      | { action: 'refresh'; channelId?: string }
      | { action: 'set_config'; paramKey: string; value: string | number; size: number },
    principal: AuthPrincipal
  ): Promise<{ device: DeviceRecord; result: CommandResult }> {
    switch (payload.action) {
      case 'switch':
        return this.controlSwitch({
          deviceQuery: deviceId,
          state: payload.state,
          channelId: payload.channelId,
          principal
        });
      case 'dimmer':
        return this.setDimmer({
          deviceQuery: deviceId,
          level: payload.level,
          channelId: payload.channelId,
          principal
        });
      case 'refresh':
        return this.refreshDeviceState({
          deviceQuery: deviceId,
          channelId: payload.channelId,
          principal
        });
      case 'set_config':
        return this.setDeviceConfig({
          deviceQuery: deviceId,
          paramKey: payload.paramKey,
          value: payload.value,
          size: payload.size,
          principal
        });
    }
  }

  recordRejectedAttempt(params: {
    principal: AuthPrincipal;
    deviceId?: string | null;
    command: string;
    payload: unknown;
    reason: string;
  }): void {
    this.writeAudit(params.principal, params.deviceId ?? null, params.command, params.payload, {
      status: 'rejected',
      message: params.reason
    });
  }

  private resolveSingleDevice(query: string): DeviceRecord {
    const matches = this.deviceRepo.resolveDevice(query);
    if (matches.length === 0) {
      throw new NotFoundError(`No device matched query: ${query}`);
    }
    if (matches.length > 1) {
      throw new ConflictError(`Ambiguous device query "${query}" matched ${matches.length} devices`, {
        candidates: matches.map((d) => ({
          deviceId: d.deviceId,
          alias: d.alias,
          room: d.room,
          modelName: d.modelName
        }))
      });
    }
    return matches[0]!;
  }

  private pickChannelId(
    device: DeviceRecord,
    requestedChannelId: string | undefined,
    preferredCapabilities: string[]
  ): string {
    if (requestedChannelId !== undefined && requestedChannelId !== '') {
      return requestedChannelId;
    }
    const preferred = device.channels.find((c) => preferredCapabilities.includes(c.capability));
    if (preferred) return preferred.channelId;
    return device.channels[0]?.channelId ?? '0';
  }

  private async dispatchDeviceCommand(
    device: DeviceRecord,
    command: DeviceCommand,
    principal: AuthPrincipal
  ): Promise<CommandResult> {
    const provider = this.providerRegistry.get(device.provider);
    if (!provider) {
      const errRes: CommandResult = {
        status: 'error',
        message: `Provider "${device.provider}" is not registered`
      };
      this.writeAudit(principal, device.deviceId, command.kind, command, errRes);
      throw new ProviderError(errRes.message);
    }

    try {
      const result = await provider.executeCommand(command);
      if (result.updatedSnapshot) {
        this.ingestionService.ingestSnapshot(result.updatedSnapshot);
      }
      this.writeAudit(principal, device.deviceId, command.kind, command, result);
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const respCode =
        typeof err === 'object' && err !== null && 'respCode' in err
          ? Number((err as { respCode?: unknown }).respCode)
          : undefined;
      const errResult: CommandResult = {
        status: 'error',
        respCode: Number.isFinite(respCode) ? respCode : undefined,
        message
      };
      this.writeAudit(principal, device.deviceId, command.kind, command, errResult);
      this.logger.warn('Device command failed', {
        deviceId: device.deviceId,
        command: command.kind,
        actor: principal.actorName,
        error: message
      });
      throw err;
    }
  }

  private writeAudit(
    principal: AuthPrincipal,
    deviceId: string | null,
    command: string,
    payload: unknown,
    result: CommandResult
  ): void {
    try {
      this.auditRepo.insertAuditLog({
        actorType: principal.actorType,
        actorName: principal.actorName,
        deviceId,
        command,
        payloadJson: JSON.stringify(payload),
        resultStatus: result.status,
        respCode: result.respCode ?? null,
        errorMessage: result.status === 'ok' || result.status === 'queued' ? null : result.message,
        createdAt: Date.now()
      });
    } catch (err) {
      this.logger.error('Failed to write audit log', { error: err });
    }
  }
}

function toIdentity(device: DeviceRecord): DeviceIdentity {
  return {
    deviceId: device.deviceId,
    homeId: device.homeId,
    provider: device.provider,
    externalId: device.externalId,
    powerSource: device.powerSource
  };
}
