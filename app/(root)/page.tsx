import type { Metadata } from "next";
import { HomePage } from "@/components/home/refresh/HomePage";

const SITE_URL = "https://cleannami.com";
const TITLE = "Home & Vacation Rental Cleaning in Volusia County | CleanNami";
const DESCRIPTION =
  "One-time Standard and Deep home cleans and vacation rental cleaning in Volusia County, from Ormond Beach to Edgewater. Insured. See your price online before you book, or call or email CleanNami.";
const SHARE_DESCRIPTION =
  "Home cleans and vacation rental cleaning from Ormond Beach to Edgewater. Insured. See your price online before you book.";
const OG_IMAGE = {
  url: `${SITE_URL}/images/home/og-image.jpg`,
  width: 1200,
  height: 630,
  alt: "Two cleaners in navy aprons and yellow gloves cleaning a modern bathroom",
};

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: `${SITE_URL}/` },
  openGraph: {
    type: "website",
    url: `${SITE_URL}/`,
    siteName: "CleanNami",
    title: TITLE,
    description: SHARE_DESCRIPTION,
    locale: "en_US",
    images: [OG_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    title: TITLE,
    description: SHARE_DESCRIPTION,
    images: [OG_IMAGE],
  },
};

const SERVED_CITIES = [
  "Ormond Beach", "Ormond-by-the-Sea", "Holly Hill", "Daytona Beach", "Daytona Beach Shores",
  "South Daytona", "Port Orange", "Ponce Inlet", "New Smyrna Beach", "Edgewater",
];

// No rating or review markup: Google does not show self-published reviews as rich results.
const businessJsonLd = {
  "@context": "https://schema.org",
  "@type": "HouseCleaningService",
  name: "CleanNami",
  url: `${SITE_URL}/`,
  telephone: "+1-407-349-7342",
  email: "cleannami@ceenami.com",
  image: OG_IMAGE.url,
  areaServed: SERVED_CITIES.map((name) => ({
    "@type": name === "Ormond-by-the-Sea" ? "Place" : "City",
    name,
  })),
};

export default function Home() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(businessJsonLd).replace(/</g, "\\u003c") }}
      />
      <HomePage />
    </>
  );
}
