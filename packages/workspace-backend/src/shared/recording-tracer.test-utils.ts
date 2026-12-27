import { Layer, Option, Tracer } from "effect";

/** Record server spans without collecting headers or other request data. */
export const recordServerSpans = () => {
  const requests: string[] = [];
  const hasParent: boolean[] = [];
  const tracer = Tracer.make({
    span(options) {
      if (options.kind === "server") {
        requests.push(options.name);
        hasParent.push(Option.isSome(options.parent));
      }
      return new Tracer.NativeSpan(options);
    },
  });
  return { requests, hasParent, layer: Layer.succeed(Tracer.Tracer, tracer) };
};
