import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { Activity, StrictMode, useState } from "react";
import { UnstyledButton } from "@/shared/components/ui/unstyled-button";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

type Point = {
  readonly subtract: (point: Point) => Point;
  readonly x: number;
  readonly y: number;
};

type MapListener = () => void;
type FakeOptions = object;

type FakeMediaQueryList = {
  readonly addEventListenerCallCount: number;
  readonly dispatchChange: () => void;
  readonly removeEventListenerCallCount: number;
};

const mapInstances: FakeMap[] = [];
const mediaQueries: FakeMediaQueryList[] = [];

class FakeMap {
  readonly dragging = {
    disable: () => {
      this.assertLive();
    },
    enable: () => {
      this.assertLive();
    },
  };
  disposed = false;
  disposedOperationCount = 0;
  offCallCount = 0;
  removeCallCount = 0;
  private readonly listeners = new globalThis.Map<string, Set<MapListener>>();

  constructor(
    readonly container: HTMLElement,
    readonly options: FakeOptions
  ) {
    mapInstances.push(this);
  }

  addLayer(_layer: FakeLayer) {
    this.assertLive();
    return this;
  }

  emit(type: string) {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }

  getSize() {
    this.assertLive();
    return makePoint(800, 600);
  }

  getZoom() {
    this.assertLive();
    return 17;
  }

  off(type: string, listener: MapListener) {
    this.offCallCount += 1;
    this.listeners.get(type)?.delete(listener);
    return this;
  }

  on(type: string, listener: MapListener) {
    this.assertLive();
    const listeners = this.listeners.get(type) ?? new Set<MapListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
    return this;
  }

  project(_coordinates: readonly [number, number], _zoom: number) {
    this.assertLive();
    return makePoint(400, 300);
  }

  remove() {
    this.removeCallCount += 1;
    this.disposed = true;
    return this;
  }

  removeLayer(_layer: FakeLayer) {
    return this;
  }

  setView(
    _coordinates: readonly [number, number],
    _zoom: number,
    _options?: FakeOptions
  ) {
    this.assertLive();
    return this;
  }

  unproject(_point: Point, _zoom: number) {
    this.assertLive();
    return [50, 14] as const;
  }

  private assertLive() {
    if (!this.disposed) return;
    this.disposedOperationCount += 1;
    throw new Error("framing used a disposed map");
  }
}

class FakeLayer {
  addTo(map: FakeMap) {
    map.addLayer(this);
    return this;
  }
}

class FakeMarker extends FakeLayer {
  constructor(
    readonly coordinates: readonly [number, number],
    readonly options: FakeOptions
  ) {
    super();
  }
}

const tileLayers: FakeTileLayer[] = [];

class FakeTileLayer extends FakeLayer {
  private readonly listeners = new globalThis.Map<string, Set<MapListener>>();

  constructor(
    readonly url: string,
    readonly options: FakeOptions
  ) {
    super();
    tileLayers.push(this);
  }

  emit(type: string) {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }

  on(type: string, listener: MapListener) {
    const listeners = this.listeners.get(type) ?? new Set<MapListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
    return this;
  }
}

const makePoint = (x: number, y: number): Point => ({
  subtract: (point) => makePoint(x - point.x, y - point.y),
  x,
  y,
});

const makeMediaQuery = (query: string): MediaQueryList => {
  const mediaQuery = originalMatchMedia(query);
  const listeners = new Set<EventListenerOrEventListenerObject>();
  const record = {
    addEventListenerCallCount: 0,
    dispatchChange: () => {
      const event = new Event("change");
      for (const listener of listeners) {
        if ("handleEvent" in listener) listener.handleEvent(event);
        else listener(event);
      }
    },
    removeEventListenerCallCount: 0,
  };

  Object.defineProperty(mediaQuery, "matches", { value: false });
  mediaQuery.addEventListener = (
    _type: string,
    listener: EventListenerOrEventListenerObject | null
  ) => {
    record.addEventListenerCallCount += 1;
    if (listener) listeners.add(listener);
  };
  mediaQuery.removeEventListener = (
    _type: string,
    listener: EventListenerOrEventListenerObject | null
  ) => {
    record.removeEventListenerCallCount += 1;
    if (listener) listeners.delete(listener);
  };

  mediaQueries.push(record);
  return mediaQuery;
};

const fakeLeaflet = {
  divIcon: (options: FakeOptions) => options,
  map: (container: HTMLElement, options?: FakeOptions) =>
    new FakeMap(container, options ?? {}),
  marker: (coordinates: readonly [number, number], options: FakeOptions) =>
    new FakeMarker(coordinates, options),
  point: makePoint,
  tileLayer: (url: string, options: FakeOptions) =>
    new FakeTileLayer(url, options),
};

mock.module("leaflet", () => ({ ...fakeLeaflet, default: fakeLeaflet }));
mock.module("leaflet/dist/leaflet.css", () => ({}));

let originalMatchMedia: typeof window.matchMedia;

beforeAll(() => {
  registerWorkspaceComponentTestEnv();
  originalMatchMedia = window.matchMedia;
});

afterEach(() => {
  cleanup();
  window.matchMedia = originalMatchMedia;
  document.body.innerHTML = "";
  mapInstances.length = 0;
  mediaQueries.length = 0;
  tileLayers.length = 0;
});

afterAll(async () => {
  await unregisterWorkspaceComponentTestEnv();
});

describe("LandingPageInteractiveMap", () => {
  test("reports its container on mount and tile loads only when no tile failed", async () => {
    const { LandingPageInteractiveMap } = await import(
      "./landing-page-interactive-map"
    );
    window.matchMedia = makeMediaQuery;
    const mounts: HTMLElement[] = [];
    let tileLoads = 0;

    render(
      <LandingPageInteractiveMap
        onMount={(container) => mounts.push(container)}
        onTilesLoad={() => {
          tileLoads += 1;
        }}
      />
    );
    const [tiles] = tileLayers;
    const [map] = mapInstances;
    assert(tiles);
    assert(map);

    expect(mounts).toEqual([map.container]);
    act(() => {
      tiles.emit("loading");
      tiles.emit("tileerror");
      tiles.emit("load");
    });
    expect(tileLoads).toBe(0);
    act(() => {
      tiles.emit("loading");
      tiles.emit("load");
    });
    expect(tileLoads).toBe(1);
  });

  test("reports when the view starts to move after its initial framing", async () => {
    const { LandingPageInteractiveMap } = await import(
      "./landing-page-interactive-map"
    );
    window.matchMedia = makeMediaQuery;
    let moves = 0;

    render(
      <LandingPageInteractiveMap
        onMoveStart={() => {
          moves += 1;
        }}
      />
    );

    const [map] = mapInstances;
    assert(map);
    expect(moves).toBe(0);
    act(() => {
      map.emit("movestart");
    });
    expect(moves).toBe(1);
  });

  test("recreates a live map when Activity reconnects the same DOM node", async () => {
    const { LandingPageInteractiveMap } = await import(
      "./landing-page-interactive-map"
    );
    window.matchMedia = makeMediaQuery;

    function ActivityHarness() {
      const [mode, setMode] = useState<"hidden" | "visible">("visible");
      return (
        <>
          <UnstyledButton
            onClick={() =>
              setMode((currentMode) =>
                currentMode === "visible" ? "hidden" : "visible"
              )
            }
          >
            Toggle activity
          </UnstyledButton>
          <Activity mode={mode}>
            <LandingPageInteractiveMap />
          </Activity>
        </>
      );
    }

    const view = render(
      <StrictMode>
        <ActivityHarness />
      </StrictMode>
    );
    const toggle = view.getByRole("button", { name: "Toggle activity" });
    const firstSetup = mapInstances[0];
    const strictModeSetup = mapInstances[1];

    expect(mapInstances).toHaveLength(2);
    expect(firstSetup).toBeDefined();
    expect(strictModeSetup).toBeDefined();
    expect(firstSetup).not.toBe(strictModeSetup);
    expect(firstSetup?.removeCallCount).toBe(1);
    expect(strictModeSetup?.removeCallCount).toBe(0);
    expect(mediaQueries).toHaveLength(2);
    expect(mediaQueries[0]?.removeEventListenerCallCount).toBe(1);
    expect(mediaQueries[1]?.removeEventListenerCallCount).toBe(0);

    await act(async () => {
      fireEvent.click(toggle);
    });

    expect(strictModeSetup?.removeCallCount).toBe(1);
    expect(strictModeSetup?.offCallCount).toBe(1);
    expect(mediaQueries[1]?.removeEventListenerCallCount).toBe(1);
    expect(() => strictModeSetup?.emit("resize")).not.toThrow();
    mediaQueries[1]?.dispatchChange();
    expect(strictModeSetup?.disposedOperationCount).toBe(0);

    await act(async () => {
      fireEvent.click(toggle);
    });

    const activityReconnectSetup = mapInstances[2];
    const strictActivityReconnectSetup = mapInstances[3];
    expect(mapInstances).toHaveLength(4);
    expect(activityReconnectSetup).toBeDefined();
    expect(strictActivityReconnectSetup).toBeDefined();
    expect(activityReconnectSetup).not.toBe(strictModeSetup);
    expect(strictActivityReconnectSetup).not.toBe(activityReconnectSetup);
    expect(activityReconnectSetup?.removeCallCount).toBe(1);
    expect(strictActivityReconnectSetup?.removeCallCount).toBe(0);
    expect(mediaQueries).toHaveLength(4);
    expect(mediaQueries[2]?.removeEventListenerCallCount).toBe(1);
    expect(mediaQueries[3]?.removeEventListenerCallCount).toBe(0);

    view.unmount();

    expect(mapInstances).toHaveLength(4);
    expect(new Set(mapInstances).size).toBe(mapInstances.length);
    expect(new Set(mapInstances.map((map) => map.container)).size).toBe(1);
    expect(
      mapInstances.every(
        (map) => map.removeCallCount === 1 && map.offCallCount === 1
      )
    ).toBe(true);
    expect(
      mediaQueries.every((mediaQuery) => {
        return mediaQuery.addEventListenerCallCount === 1;
      })
    ).toBe(true);
    expect(
      mediaQueries.every(
        (mediaQuery) => mediaQuery.removeEventListenerCallCount === 1
      )
    ).toBe(true);
    for (const map of mapInstances) {
      expect(() => map.emit("resize")).not.toThrow();
      expect(map.disposedOperationCount).toBe(0);
    }
  });
});
