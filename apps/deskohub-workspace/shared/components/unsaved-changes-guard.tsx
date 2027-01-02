"use client";

import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

type UnsavedChangesOptions = {
  readonly enabled: boolean;
  readonly isDirty: () => boolean;
  readonly message: string;
};

export type UnsavedChangesRegistration = {
  readonly enabled: () => boolean;
  readonly isDirty: () => boolean;
  readonly message: () => string;
};

type ConfirmUnsavedChangesOptions = {
  readonly allowNextTraverse?: boolean;
  readonly registrations?: ReadonlySet<UnsavedChangesRegistration>;
};

type UnsavedChangesContextValue = {
  readonly allowNextUnload: () => void;
  readonly confirm: (options?: ConfirmUnsavedChangesOptions) => boolean;
  readonly register: (registration: UnsavedChangesRegistration) => () => void;
  readonly sync: () => void;
};

function confirmRegistrationSet(
  registrations: ReadonlySet<UnsavedChangesRegistration>
): "clean" | "accepted" | "declined" {
  for (const registration of registrations) {
    if (registration.enabled() && registration.isDirty()) {
      return window.confirm(registration.message()) ? "accepted" : "declined";
    }
  }
  return "clean";
}

const defaultContext: UnsavedChangesContextValue = {
  allowNextUnload: () => {},
  confirm: (options) =>
    options?.registrations
      ? confirmRegistrationSet(options.registrations) !== "declined"
      : true,
  register: () => () => {},
  sync: () => {},
};

const UnsavedChangesContext = createContext(defaultContext);

function hasDirtyGuard(registrations: ReadonlySet<UnsavedChangesRegistration>) {
  return [...registrations].some(
    ({ enabled, isDirty }) => enabled() && isDirty()
  );
}

export function UnsavedChangesProvider({
  children,
}: {
  readonly children: ReactNode;
}) {
  const registrationsRef = useRef(new Set<UnsavedChangesRegistration>());
  const allowNextUnloadRef = useRef(false);
  const approvedForNextTraverseRef =
    useRef<ReadonlySet<UnsavedChangesRegistration> | null>(null);
  const approvedTraverseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const [hasDirty, setHasDirty] = useState(false);

  const [context] = useState<UnsavedChangesContextValue>(() => {
    const clearApprovedTraverse = () => {
      if (approvedTraverseTimerRef.current !== null) {
        clearTimeout(approvedTraverseTimerRef.current);
        approvedTraverseTimerRef.current = null;
      }
      approvedForNextTraverseRef.current = null;
    };

    const sync = () => {
      const dirty = hasDirtyGuard(registrationsRef.current);
      if (!dirty) {
        allowNextUnloadRef.current = false;
        clearApprovedTraverse();
      }
      setHasDirty(dirty);
    };

    const confirm = (options?: ConfirmUnsavedChangesOptions) => {
      const targets = options?.registrations ?? registrationsRef.current;
      const outcome = confirmRegistrationSet(targets);
      if (outcome === "declined") return false;
      if (outcome === "accepted" && options?.allowNextTraverse) {
        clearApprovedTraverse();
        approvedForNextTraverseRef.current = new Set(targets);
        // Expire the one-shot traverse approval if the caller's exit never
        // triggers a cancelable history traverse (e.g. empty history stack).
        approvedTraverseTimerRef.current = setTimeout(
          clearApprovedTraverse,
          250
        );
      }
      return true;
    };

    return {
      allowNextUnload: () => {
        if (hasDirtyGuard(registrationsRef.current))
          allowNextUnloadRef.current = true;
      },
      confirm,
      register: (registration) => {
        registrationsRef.current.add(registration);
        sync();

        return () => {
          registrationsRef.current.delete(registration);
          sync();
        };
      },
      sync,
    };
  });

  useEffect(
    () => () => {
      if (approvedTraverseTimerRef.current !== null) {
        clearTimeout(approvedTraverseTimerRef.current);
        approvedTraverseTimerRef.current = null;
      }
      approvedForNextTraverseRef.current = null;
    },
    []
  );

  useEffect(() => {
    if (!hasDirty) return;

    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!hasDirtyGuard(registrationsRef.current)) {
        allowNextUnloadRef.current = false;
        return;
      }
      if (allowNextUnloadRef.current) {
        allowNextUnloadRef.current = false;
        return;
      }

      event.preventDefault();
      event.returnValue = "";
    };

    const handleNavigate = (event: NavigateEvent) => {
      if (
        event.defaultPrevented ||
        !event.cancelable ||
        !event.destination.sameDocument ||
        event.navigationType !== "traverse" ||
        event.hashChange
      ) {
        return;
      }

      const approved = approvedForNextTraverseRef.current;
      if (approvedTraverseTimerRef.current !== null) {
        clearTimeout(approvedTraverseTimerRef.current);
        approvedTraverseTimerRef.current = null;
      }
      approvedForNextTraverseRef.current = null;

      const remaining = approved
        ? new Set(
            [...registrationsRef.current].filter(
              (registration) => !approved.has(registration)
            )
          )
        : registrationsRef.current;

      if (confirmRegistrationSet(remaining) === "declined") {
        event.preventDefault();
      }
    };

    globalThis.addEventListener("beforeunload", handleBeforeUnload);
    const navigation = window.navigation;
    navigation?.addEventListener("navigate", handleNavigate);

    return () => {
      globalThis.removeEventListener("beforeunload", handleBeforeUnload);
      navigation?.removeEventListener("navigate", handleNavigate);
    };
  }, [hasDirty]);

  return (
    <UnsavedChangesContext.Provider value={context}>
      {children}
    </UnsavedChangesContext.Provider>
  );
}

export function useUnsavedChanges({
  enabled,
  isDirty,
  message,
}: UnsavedChangesOptions): UnsavedChangesRegistration {
  const context = useContext(UnsavedChangesContext);
  const optionsRef = useRef({ enabled, isDirty, message });
  const [registration] = useState<UnsavedChangesRegistration>(() => ({
    enabled: () => optionsRef.current.enabled,
    isDirty: () => optionsRef.current.isDirty(),
    message: () => optionsRef.current.message,
  }));

  useLayoutEffect(() => {
    optionsRef.current = { enabled, isDirty, message };
    context.sync();
  });

  useEffect(() => context.register(registration), [context, registration]);

  return registration;
}

export function useConfirmDiscardChanges() {
  return useContext(UnsavedChangesContext).confirm;
}

export function useAllowNextUnload() {
  return useContext(UnsavedChangesContext).allowNextUnload;
}
