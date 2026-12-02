"use client";

import type { CloudinaryPublicId } from "@deskohub/cloudinary/schema";
import { CloudinaryImage } from "@deskohub/cloudinary-image";
import { ImageOff } from "lucide-react";
import { useState } from "react";

type FounderProfileImageProps = {
  alt: string;
  publicId: CloudinaryPublicId;
};

export function FounderProfileImage({
  alt,
  publicId,
}: FounderProfileImageProps) {
  const [hasImageError, setHasImageError] = useState(false);

  return (
    <>
      <div className="grid h-full place-items-center bg-linear-145 from-founder-photo-from to-founder-photo-to">
        <ImageOff aria-hidden="true" className="size-10 text-white/45" />
      </div>
      {!hasImageError && (
        <CloudinaryImage
          alt={alt}
          aspectRatio={1}
          className="absolute inset-0"
          gravity="auto:thirds_0"
          onError={() => setHasImageError(true)}
          preload={false}
          source={publicId}
          size={{ width: "fill", height: "fill" }}
          sizes="(min-width: 640px) 160px, 112px"
          variant="gallery"
        />
      )}
    </>
  );
}
