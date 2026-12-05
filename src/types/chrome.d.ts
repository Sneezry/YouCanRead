declare namespace chrome {
  namespace runtime {
    const id: string | undefined;

    interface LastError {
      message?: string;
    }
    const lastError: LastError | undefined;

    interface MessageSender {
      tab?: tabs.Tab;
      frameId?: number;
      id?: string;
      url?: string;
    }

    interface InstalledDetails {
      reason: string;
    }

    interface Port {
      name: string;
      sender?: MessageSender;
      disconnect(): void;
      postMessage(message: any): void;
      onDisconnect: {
        addListener(callback: (port: Port) => void): void;
        removeListener(callback: (port: Port) => void): void;
      };
      onMessage: {
        addListener(callback: (message: any, port: Port) => void): void;
        removeListener(callback: (message: any, port: Port) => void): void;
      };
    }

    const onInstalled: {
      addListener(callback: (details: InstalledDetails) => void): void;
    };
    const onStartup: {
      addListener(callback: () => void): void;
    };
    const onConnect: {
      addListener(callback: (port: Port) => void): void;
    };
    const onMessage: {
      addListener(
        callback: (
          message: any,
          sender: MessageSender,
          sendResponse: (response?: any) => void
        ) => boolean | void
      ): void;
    };

    function connect(connectInfo?: { name?: string }): Port;
    function sendMessage<T = any>(message: any): Promise<T>;
    function getPlatformInfo(callback: (platformInfo: { os: string; arch: string }) => void): void;
    function openOptionsPage(): Promise<void>;
    function getURL(path: string): string;
  }

  namespace storage {
    interface StorageChange {
      oldValue?: any;
      newValue?: any;
    }
    interface StorageArea {
      get(keys?: string | string[] | Record<string, any> | null): Promise<Record<string, any>>;
      set(items: Record<string, any>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    }
    const local: StorageArea;
    const session: StorageArea | undefined;
    const onChanged:
      | {
          addListener(
            callback: (changes: Record<string, StorageChange>, areaName: string) => void
          ): void;
          removeListener(
            callback: (changes: Record<string, StorageChange>, areaName: string) => void
          ): void;
        }
      | undefined;
  }

  namespace contextMenus {
    type ContextType =
      | "all"
      | "page"
      | "frame"
      | "selection"
      | "link"
      | "editable"
      | "image"
      | "video"
      | "audio";

    interface CreateProperties {
      id?: string;
      title?: string;
      contexts?: ContextType[];
    }

    interface UpdateProperties {
      title?: string;
      contexts?: ContextType[];
    }

    interface OnClickData {
      menuItemId: string | number;
      pageUrl?: string;
      frameUrl?: string;
      selectionText?: string;
    }

    const onClicked: {
      addListener(callback: (info: OnClickData, tab?: tabs.Tab) => void): void;
    };

    function create(createProperties: CreateProperties, callback?: () => void): string | number;
    function update(
      id: string | number,
      updateProperties: UpdateProperties,
      callback?: () => void
    ): void;
    function removeAll(callback?: () => void): void;
  }

  namespace tabs {
    interface Tab {
      id?: number;
      url?: string;
      title?: string;
      active?: boolean;
    }

    interface TabChangeInfo {
      status?: string;
      url?: string;
    }

    const onRemoved: {
      addListener(callback: (tabId: number) => void): void;
    };
    const onUpdated: {
      addListener(callback: (tabId: number, changeInfo: TabChangeInfo, tab: Tab) => void): void;
    };

    function sendMessage<T = any>(tabId: number, message: any): Promise<T>;
  }

  namespace scripting {
    interface InjectionTarget {
      tabId: number;
      allFrames?: boolean;
      frameIds?: number[];
    }

    interface ScriptInjection {
      target: InjectionTarget;
      files?: string[];
    }

    function executeScript(injection: ScriptInjection): Promise<unknown[]>;
  }

  namespace notifications {
    type TemplateType = "basic" | "image" | "list" | "progress";

    interface NotificationOptions {
      type?: TemplateType;
      iconUrl?: string;
      title?: string;
      message?: string;
      progress?: number;
      silent?: boolean;
      requireInteraction?: boolean;
    }

    interface NotificationCreateOptions extends NotificationOptions {
      type: TemplateType;
      iconUrl: string;
      title: string;
      message: string;
    }

    const onClosed: {
      addListener(callback: (notificationId: string, byUser: boolean) => void): void;
    };

    function create(
      notificationId: string,
      options: NotificationCreateOptions,
      callback?: (notificationId: string) => void
    ): void;
    function update(
      notificationId: string,
      options: NotificationOptions,
      callback?: (wasUpdated: boolean) => void
    ): void;
    function clear(notificationId: string, callback?: (wasCleared: boolean) => void): void;
  }
}
