import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return { id: "/", name: "TutorSeekers", short_name: "TutorSeekers", description: "TutorSeekers, a home for tutoring and learning.", start_url: "/", scope: "/", display: "standalone", background_color: "#FCF9F4", theme_color: "#0B2B42", icons: [
    { src: "/push-icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/push-icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
  ] };
}
