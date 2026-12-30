/**
 * Project Status Service
 * Tracks the chat streams running in every project via WebSocket, so every
 * device shows the same busy / waiting-for-input indicators.
 * Fully realtime - no cache, no polling
 *
 * Single event: `projects:presence-updated` contains full state
 */

import ws, { onWsReconnect } from '$frontend/utils/ws';
import { debug } from '$shared/utils/logger';
import type { EngineActivityStatus, TrackedBackgroundTask } from '$shared/types/unified';

export interface ProjectStatus {
  projectId: string;
  hasActiveStreams: boolean;
  activeStreamCount: number;
  streams: {
    streamId: string;
    chatSessionId: string;
    /** Worktree the stream runs in; null = the main project tree. */
    worktreeId?: string | null;
    status: string;
    startedAt: string;
    messagesCount: number;
    isWaitingInput?: boolean;
    /** Background work the engine started: running, then the last few that ended. */
    backgroundTasks?: TrackedBackgroundTask[];
    /** Why the running turn is stuck (retrying / silent); null while output flows. */
    engineStatus?: EngineActivityStatus | null;
  }[];
  /** Processes AI left running in this project's chats, whether or not a turn runs. */
  agentProcesses?: Array<TrackedBackgroundTask & { chatSessionId: string }>;
}

class ProjectStatusService {
  private currentProjectId: string | null = null;
  private initialized = false;
  private statusUpdateCallbacks: Set<(statuses: ProjectStatus[], sentAt: number) => void> = new Set();
  private unsubscribe: (() => void) | null = null;

  /**
   * Initialize the service - sets up WS listener
   * Called automatically on first use
   */
  initialize(): void {
    if (typeof window === 'undefined' || this.initialized) return;

    // Re-join after WebSocket reconnection. Without this, the new connection
    // receives no initial status and panels (Git, Terminal, Preview, etc.)
    // miss what is running.
    onWsReconnect(() => {
      if (this.currentProjectId) {
        ws.emit('projects:join', {});
        debug.log('project', 'Re-joined project status after reconnection');
      }
    });

    this.unsubscribe = ws.on('projects:presence-updated', (data) => {
      try {
        if (data.type === 'presence-updated' && data.data) {
          const statuses = Array.isArray(data.data) ? data.data : [data.data];
          this.statusUpdateCallbacks.forEach(callback => {
            try {
              callback(statuses, data.timestamp);
            } catch (error) {
              debug.error('project', 'Error in status callback:', error);
            }
          });
        }
      } catch (error) {
        debug.error('project', 'Error handling status update:', error);
      }
    });

    this.initialized = true;
  }

  /**
   * Subscribe to real-time status updates
   * Auto-initializes WS listener if not done yet
   * `sentAt` is the server's clock when it sent the update.
   */
  onStatusUpdate(callback: (statuses: ProjectStatus[], sentAt: number) => void): () => void {
    this.statusUpdateCallbacks.add(callback);
    this.initialize();

    return () => {
      this.statusUpdateCallbacks.delete(callback);
    };
  }

  /**
   * A project was opened on this device - request the current status
   */
  startTracking(projectId: string): void {
    if (typeof window === 'undefined') return;

    this.initialize();
    this.currentProjectId = projectId;
    ws.emit('projects:join', {});
  }

  /**
   * The project was closed on this device
   */
  stopTracking(): void {
    this.currentProjectId = null;
  }

  cleanup(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.statusUpdateCallbacks.clear();
    this.initialized = false;
  }
}

export const projectStatusService = new ProjectStatusService();
