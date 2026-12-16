// The Run provider also supports building programs. Only external,
// digest-pinned images are permitted here. Its build dependencies have
// no local filesystem and cannot start Docker or any other subprocess.
import { DockerLive } from "@alchemy.run/docker/Docker";
import { AlchemyContext } from "alchemy/AlchemyContext";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Spawner from "effect/process/ChildProcessSpawner";

const noBuild = Layer.mergeAll(
  Layer.succeed(AlchemyContext, {
    dotAlchemy: "/dev/null",
    dev: false,
    adopt: false,
  }),
  Layer.succeed(
    Spawner.ChildProcessSpawner,
    Spawner.make(() => Effect.die("Preview image build refused"))
  ),
  FileSystem.layerNoop({}),
  Path.layer
);
export const externalImagesOnly = DockerLive.pipe(Layer.provideMerge(noBuild));
