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
    function getContexts(filter: {
      contextTypes: ["OFFSCREEN_DOCUMENT"];
      documentUrls: string[];
    }): Promise<{ contextType: "OFFSCREEN_DOCUMENT"; documentUrl?: string }[]>;
  }

  namespace offscreen {
    function createDocument(parameters: {
      url: string;
      reasons: ["AUDIO_PLAYBACK"];
      justification: string;
    }): Promise<void>;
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
      windowId?: number;
    }

    interface QueryInfo {
      active?: boolean;
      currentWindow?: boolean;
      lastFocusedWindow?: boolean;
      windowId?: number;
    }

    interface TabChangeInfo {
      status?: string;
      url?: string;
    }

    interface TabActiveInfo {
      tabId: number;
      windowId: number;
    }

    const onActivated: {
      addListener(callback: (activeInfo: TabActiveInfo) => void): void;
    };
    const onRemoved: {
      addListener(callback: (tabId: number) => void): void;
    };
    const onUpdated: {
      addListener(callback: (tabId: number, changeInfo: TabChangeInfo, tab: Tab) => void): void;
    };

    function query(queryInfo: QueryInfo): Promise<Tab[]>;
    function sendMessage<T = any>(tabId: number, message: any): Promise<T>;
  }

  namespace windows {
    const WINDOW_ID_NONE: number;
    const onFocusChanged:
      | {
          addListener(callback: (windowId: number) => void): void;
        }
      | undefined;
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

  namespace action {
    interface BadgeTextDetails {
      text?: string;
      tabId?: number;
    }

    interface BadgeColorDetails {
      color: string | [number, number, number, number];
      tabId?: number;
    }

    interface TitleDetails {
      title: string;
      tabId?: number;
    }

    function setBadgeText(details: BadgeTextDetails): Promise<void>;
    function setBadgeBackgroundColor(details: BadgeColorDetails): Promise<void>;
    const setBadgeTextColor: ((details: BadgeColorDetails) => Promise<void>) | undefined;
    function setTitle(details: TitleDetails): Promise<void>;
  }

  namespace i18n {
    function getMessage(
      messageName: string,
      substitutions?: string | string[]
    ): string;
    function getUILanguage(): string;
    function getAcceptLanguages(callback?: (languages: string[]) => void): Promise<string[]> | void;
  }
}
