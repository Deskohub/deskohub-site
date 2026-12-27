import { describe, expect, test } from "bun:test";
import type { CustomerAvatarRejectionReason } from "@deskohub/workspace-customer-api";
import { Effect, Layer, Option } from "effect";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { accountAtom } from "../../../customer-api/customer-data-runtime";
import { CustomerViewError } from "../../../customer-api/customer-view-error";
import {
  DeviceCapabilityFailed,
  ImageLibrary,
  type PickedImage,
} from "../../../customer-api/device-capabilities";
import {
  makeCustomerDataRegistry,
  makeFakeCustomerData,
  settle,
} from "../../../customer-api/testing/customer-data-test-registry";
import {
  fakeCustomerDataLayer,
  makeFakeDevice,
} from "../../../customer-api/testing/fake-customer-data";
import { FakeWorkspace } from "../../../customer-api/testing/fake-workspace";
import { eventually } from "../../../testing/eventually";
import {
  type AvatarAction,
  AvatarFeedback,
  avatarActionAtom,
  avatarFeedback,
  isAvatarBusy,
} from "./avatar-action";

const pngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGP4f5CdJMQwqmFUw/DVAADb58cQQtPrLAAAAABJRU5ErkJggg==";
const pngBytes = Uint8Array.from(atob(pngBase64), (c) => c.charCodeAt(0));

const pickedPng = (overrides: Partial<PickedImage> = {}): PickedImage => ({
  uri: `data:image/png;base64,${pngBase64}`,
  name: "sample.png",
  mimeType: "image/png",
  size: pngBytes.length,
  ...overrides,
});

const waitFor = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>
) =>
  Effect.runPromise(
    Effect.result(
      AtomRegistry.getResult(atom, { suspendOnWaiting: true })(registry)
    )
  );

/** Runs one avatar action to its end and returns the section's feedback. */
const act = async (
  registry: AtomRegistry.AtomRegistry,
  action: AvatarAction
) => {
  registry.mount(avatarActionAtom);
  registry.set(avatarActionAtom, action);
  await waitFor(registry, avatarActionAtom);
  return avatarFeedback(registry.get(avatarActionAtom));
};

const withAvatar = (workspace: FakeWorkspace) => {
  const { account } = workspace.data;
  if (account.kind !== "linked") throw new Error("expected a linked account");
  workspace.setAccount({
    ...account,
    avatar: {
      kind: "available",
      avatar: { url: "https://cdn.example/avatar.png", version: 1 },
    },
  });
  return workspace;
};

const withAvatarsHidden = (workspace: FakeWorkspace) => {
  const { account } = workspace.data;
  if (account.kind !== "linked") throw new Error("expected a linked account");
  workspace.setAccount({ ...account, avatar: { kind: "hidden" } });
  return workspace;
};

describe("changing the avatar", () => {
  test("uploads the picked image as one file part and refreshes the account", async () => {
    const { registry, workspace, device } = makeFakeCustomerData("linked");
    device.pickedImage = Option.some(pickedPng());
    registry.mount(accountAtom);
    await settle(registry, accountAtom);

    const feedback = await act(registry, "change");
    const account = await settle(registry, accountAtom);

    expect(feedback).toEqual(AvatarFeedback.Updated());
    expect(workspace.calls).toEqual([
      "getAccount",
      "uploadAvatar",
      "getAccount",
    ]);
    expect(workspace.avatarUploads).toHaveLength(1);
    const [parts] = workspace.avatarUploads;
    expect(parts).toHaveLength(1);
    expect(parts?.[0]).toMatchObject({
      _tag: "File",
      field: "file",
      name: "sample.png",
      contentType: "image/png",
    });
    expect(parts?.[0]?._tag === "File" && [...parts[0].bytes]).toEqual([
      ...pngBytes,
    ]);
    expect(account).toMatchObject({
      success: {
        avatar: { kind: "available", avatar: { url: expect.any(String) } },
      },
    });
  });

  test("a cancelled pick sends nothing and shows nothing", async () => {
    const { registry, workspace } = makeFakeCustomerData("linked");

    const feedback = await act(registry, "change");

    expect(feedback).toEqual(AvatarFeedback.Idle());
    expect(isAvatarBusy(feedback)).toBe(false);
    expect(workspace.calls).toEqual([]);
  });

  test.each([
    [{ mimeType: "image/gif" }, "unsupported-format"],
    [{ size: 2 * 1024 * 1024 + 1 }, "file-too-large"],
  ] as const)("refuses %o before uploading", async (overrides, reason) => {
    const { registry, workspace, device } = makeFakeCustomerData("linked");
    device.pickedImage = Option.some(pickedPng(overrides));

    const feedback = await act(registry, "change");

    expect(feedback).toEqual(AvatarFeedback.Rejected({ reason }));
    expect(workspace.calls).toEqual([]);
  });

  test.each<CustomerAvatarRejectionReason>([
    "file-missing",
    "file-too-large",
    "unsupported-format",
    "undecodable-image",
    "image-dimensions-too-large",
  ])("shows the Workspace's %s refusal as its own reason", async (reason) => {
    const { registry, workspace, device } = makeFakeCustomerData("linked");
    device.pickedImage = Option.some(pickedPng());
    workspace.rejectNextAvatar(reason);
    registry.mount(accountAtom);
    await settle(registry, accountAtom);

    const feedback = await act(registry, "change");

    expect(feedback).toEqual(AvatarFeedback.Rejected({ reason }));
    expect(workspace.calls).toEqual(["getAccount", "uploadAvatar"]);
  });

  test("hides the section when the release withholds avatars", async () => {
    const { registry, workspace, device } = makeFakeCustomerData(
      "linked",
      withAvatarsHidden(FakeWorkspace.forKind("linked"))
    );
    device.pickedImage = Option.some(pickedPng());

    const feedback = await act(registry, "change");

    expect(feedback).toEqual(AvatarFeedback.Withheld());
    expect(workspace.avatarUploads).toEqual([]);
  });

  test("reads the account again when it no longer has a usable profile", async () => {
    const { registry, workspace, device } = makeFakeCustomerData(
      "linked",
      FakeWorkspace.forKind("support-required")
    );
    device.pickedImage = Option.some(pickedPng());
    registry.mount(accountAtom);
    await settle(registry, accountAtom);

    const feedback = await act(registry, "change");
    await settle(registry, accountAtom);

    expect(feedback).toMatchObject({
      _tag: "Failed",
      error: { _tag: "LinkRequired", reason: "support-required" },
    });
    expect(workspace.calls).toEqual([
      "getAccount",
      "uploadAvatar",
      "getAccount",
    ]);
  });

  test.each([
    "unavailable-once-applied",
    "transport-failure",
    "unreadable-answer",
  ] as const)(
    "a photo saved although the answer was %s shows as updated",
    async (answer) => {
      const { registry, workspace, device } = makeFakeCustomerData(
        "linked",
        withAvatar(FakeWorkspace.forKind("linked"))
      );
      device.pickedImage = Option.some(pickedPng());
      workspace.fail("uploadAvatar", answer);
      registry.mount(accountAtom);
      await settle(registry, accountAtom);

      const feedback = await act(registry, "change");
      const account = await settle(registry, accountAtom);

      expect(feedback).toEqual(AvatarFeedback.Updated());
      expect(workspace.avatarUploads).toHaveLength(1);
      const saved = workspace.data.account;
      if (saved.kind !== "linked") throw new Error("expected a linked account");
      expect(account).toMatchObject({ success: { avatar: saved.avatar } });
    }
  );

  test("an unclear answer over the photo already there means it isn't saved yet", async () => {
    const { registry, workspace, device } = makeFakeCustomerData(
      "linked",
      withAvatar(FakeWorkspace.forKind("linked"))
    );
    device.pickedImage = Option.some(pickedPng());
    workspace.fail("uploadAvatar", "service-unavailable");
    registry.mount(accountAtom);
    await settle(registry, accountAtom);

    expect(await act(registry, "change")).toEqual(
      AvatarFeedback.Failed({ error: CustomerViewError.NotSaved() })
    );
  });

  // The Workspace answers no photo also while it can't look the photo up.
  test("an unclear answer with no photo to see stays unknown", async () => {
    const { registry, workspace, device } = makeFakeCustomerData("linked");
    device.pickedImage = Option.some(pickedPng());
    workspace.fail("uploadAvatar", "service-unavailable");
    registry.mount(accountAtom);
    await settle(registry, accountAtom);

    expect(await act(registry, "change")).toEqual(
      AvatarFeedback.Failed({ error: CustomerViewError.SaveUnknown() })
    );
  });

  test("an unclear answer keeps the account on screen when it can't be read", async () => {
    const { registry, workspace, device } = makeFakeCustomerData("linked");
    device.pickedImage = Option.some(pickedPng());
    workspace.fail("uploadAvatar", "unavailable-once-applied");
    registry.mount(accountAtom);
    await settle(registry, accountAtom);
    workspace.fail("getAccount", "service-unavailable", 3);

    expect(await act(registry, "change")).toEqual(
      AvatarFeedback.Failed({ error: CustomerViewError.SaveUnknown() })
    );
    await settle(registry, accountAtom);
    expect(AsyncResult.value(registry.get(accountAtom))).toEqual(
      Option.some(expect.objectContaining({ kind: "linked" }))
    );
  });

  test("an unreadable picked file fails before anything is sent", async () => {
    const { registry, workspace, device } = makeFakeCustomerData("linked");
    device.pickedImage = Option.some(
      pickedPng({ uri: "file:///nonexistent/deskohub-avatar.png" })
    );

    const feedback = await act(registry, "change");

    expect(feedback).toEqual(AvatarFeedback.FileUnreadable());
    expect(workspace.calls).toEqual([]);
  });

  test("a picker that fails to open says so", async () => {
    const workspace = FakeWorkspace.forKind("linked");
    const registry = makeCustomerDataRegistry(
      Layer.merge(
        fakeCustomerDataLayer({ workspace, device: makeFakeDevice() }),
        Layer.succeed(ImageLibrary, {
          pickImage: Effect.fail(
            new DeviceCapabilityFailed({ capability: "image-library" })
          ),
        })
      )
    );

    const feedback = await act(registry, "change");

    expect(feedback).toEqual(AvatarFeedback.PickerFailed());
    expect(workspace.calls).toEqual([]);
  });
});

describe("removing the avatar", () => {
  test("removes it and refreshes the account", async () => {
    const { registry, workspace } = makeFakeCustomerData(
      "linked",
      withAvatar(FakeWorkspace.forKind("linked"))
    );
    registry.mount(accountAtom);
    await settle(registry, accountAtom);

    const feedback = await act(registry, "remove");
    const account = await settle(registry, accountAtom);

    expect(feedback).toEqual(AvatarFeedback.Removed());
    expect(workspace.calls).toEqual([
      "getAccount",
      "removeAvatar",
      "getAccount",
    ]);
    expect(account).toMatchObject({
      success: { avatar: { kind: "available", avatar: null } },
    });
  });

  test("an unclear removal of a photo still there means it isn't removed yet", async () => {
    const { registry, workspace } = makeFakeCustomerData(
      "linked",
      withAvatar(FakeWorkspace.forKind("linked"))
    );
    workspace.fail("removeAvatar", "service-unavailable");

    expect(await act(registry, "remove")).toEqual(
      AvatarFeedback.Failed({ error: CustomerViewError.NotSaved() })
    );
  });

  // The Workspace answers no photo also while it can't look the photo up.
  test.each(["unavailable-once-applied", "transport-failure"] as const)(
    "a removal whose answer was %s stays unknown once no photo shows",
    async (answer) => {
      const { registry, workspace } = makeFakeCustomerData(
        "linked",
        withAvatar(FakeWorkspace.forKind("linked"))
      );
      workspace.fail("removeAvatar", answer);

      expect(await act(registry, "remove")).toEqual(
        AvatarFeedback.Failed({ error: CustomerViewError.SaveUnknown() })
      );
    }
  );

  test("hides the section when the release withholds avatars", async () => {
    const { registry } = makeFakeCustomerData(
      "linked",
      withAvatarsHidden(FakeWorkspace.forKind("linked"))
    );

    expect(await act(registry, "remove")).toEqual(AvatarFeedback.Withheld());
  });
});

describe("the photo on screen after an unclear answer", () => {
  const shownPhoto = async (registry: AtomRegistry.AtomRegistry) => {
    await settle(registry, accountAtom);
    const account = Option.getOrThrow(
      AsyncResult.value(registry.get(accountAtom))
    );
    return account.kind === "linked" && account.avatar.kind === "available"
      ? account.avatar.avatar
      : undefined;
  };
  const unclear = ["transport-failure", "unavailable-once-applied"] as const;

  test.each(unclear)("a removed photo leaves it (%s)", async (answer) => {
    const { registry, workspace } = makeFakeCustomerData(
      "linked",
      withAvatar(FakeWorkspace.forKind("linked"))
    );
    registry.mount(accountAtom);
    await settle(registry, accountAtom);
    workspace.fail("removeAvatar", answer);

    await act(registry, "remove");

    expect(await shownPhoto(registry)).toBeNull();
  });

  test.each(unclear)("a first photo appears (%s)", async (answer) => {
    const { registry, workspace, device } = makeFakeCustomerData("linked");
    device.pickedImage = Option.some(pickedPng());
    registry.mount(accountAtom);
    await settle(registry, accountAtom);
    workspace.fail("uploadAvatar", answer);

    await act(registry, "change");

    expect(await shownPhoto(registry)).toMatchObject({
      url: expect.any(String),
    });
  });
});

test("an unclear upload counts as saved although the account was read again meanwhile", async () => {
  const { registry, workspace, device } = makeFakeCustomerData(
    "linked",
    withAvatar(FakeWorkspace.forKind("linked"))
  );
  device.pickedImage = Option.some(pickedPng());
  registry.mount(accountAtom);
  await settle(registry, accountAtom);
  const answer = Promise.withResolvers<void>();
  workspace.avatarAnswerDelay = answer.promise;
  workspace.fail("uploadAvatar", "unavailable-once-applied");

  const feedback = act(registry, "change");
  await Effect.runPromise(
    eventually(() => {
      const { account } = workspace.data;
      return (
        account.kind === "linked" &&
        account.avatar.kind === "available" &&
        account.avatar.avatar?.version !== 1
      );
    })
  );
  registry.refresh(accountAtom);
  await settle(registry, accountAtom);
  answer.resolve();

  expect(await feedback).toEqual(AvatarFeedback.Updated());
});

// No photo on screen may be a failed lookup, so a photo after the upload may
// be an older one.
test("an unclear upload stays unknown when no photo showed before it", async () => {
  const { registry, workspace, device } = makeFakeCustomerData("linked");
  device.pickedImage = Option.some(pickedPng());
  registry.mount(accountAtom);
  await settle(registry, accountAtom);
  workspace.fail("uploadAvatar", "unavailable-once-applied");

  expect(await act(registry, "change")).toEqual(
    AvatarFeedback.Failed({ error: CustomerViewError.SaveUnknown() })
  );
});

describe("while an action runs", () => {
  test("the controls wait and the upload announces itself", async () => {
    const { registry, workspace, device } = makeFakeCustomerData("linked");
    device.pickedImage = Option.some(pickedPng());
    workspace.fail("uploadAvatar", "hang");
    registry.mount(avatarActionAtom);

    registry.set(avatarActionAtom, "change");
    await Bun.sleep(50);
    const feedback = avatarFeedback(registry.get(avatarActionAtom));

    expect(feedback).toEqual(AvatarFeedback.Uploading());
    expect(isAvatarBusy(feedback)).toBe(true);
  });

  test("the controls wait, silently, while the picker is open", async () => {
    const workspace = FakeWorkspace.forKind("linked");
    const registry = makeCustomerDataRegistry(
      Layer.merge(
        fakeCustomerDataLayer({ workspace, device: makeFakeDevice() }),
        Layer.succeed(ImageLibrary, { pickImage: Effect.never })
      )
    );
    registry.mount(avatarActionAtom);

    registry.set(avatarActionAtom, "change");
    await Bun.sleep(50);
    const feedback = avatarFeedback(registry.get(avatarActionAtom));

    expect(feedback).toEqual(AvatarFeedback.Picking());
    expect(isAvatarBusy(feedback)).toBe(true);
    expect(workspace.calls).toEqual([]);
  });

  test("the controls wait while the avatar is removed", async () => {
    const { registry, workspace } = makeFakeCustomerData(
      "linked",
      withAvatar(FakeWorkspace.forKind("linked"))
    );
    workspace.fail("removeAvatar", "hang");
    registry.mount(avatarActionAtom);

    registry.set(avatarActionAtom, "remove");
    await Bun.sleep(50);
    const feedback = avatarFeedback(registry.get(avatarActionAtom));

    expect(feedback).toEqual(AvatarFeedback.Removing());
    expect(isAvatarBusy(feedback)).toBe(true);
  });
});
