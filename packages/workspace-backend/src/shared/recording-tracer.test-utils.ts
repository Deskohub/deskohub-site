import { Layer, Tracer } from "effect";

/** Record server spans without collecting headers or other request data. */
export const recordServerSpans = () => {
  const requests: string[] = [];
  const tracer = Tracer.make({
    span(options) {
      if (options.kind === "server") requests.push(options.name);
      return new Tracer.NativeSpan(options);
    },
  });
  return { requests, layer: Layer.succeed(Tracer.Tracer, tracer) };
};
