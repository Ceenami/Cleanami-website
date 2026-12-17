import Image, { getImageProps } from "next/image";
import localFont from "next/font/local";
import { preload } from "react-dom";
import { Camera, Check, ClipboardCheck, Mail, Phone, ShieldCheck, Star, Tag } from "lucide-react";
import { ContactLink } from "@/components/ContactLink";
import { BookButton } from "./BookButton";
import { FounderChip } from "./FounderChip";
import { SetupCallButton } from "./SetupCallButton";
import { REVIEWS, type Review } from "./reviews";
import { FAQS } from "./faqs";
import { ReviewsCarousel } from "./ReviewsCarousel";
import s from "./home.module.css";

const figtree = localFont({
  src: "./fonts/figtree-latin.woff2",
  weight: "400 800",
  display: "swap",
  variable: "--font-figtree",
});

const PHONE_HREF = "tel:+14073497342";
const PHONE_LABEL = "(407) 349-7342";
const EMAIL = "cleannami@ceenami.com";
const FOUNDER_IMAGE = "/images/ceenami-headshot.jpg";

const HERO_ALT = "A smiling cleaner in a navy apron and yellow gloves wiping a bathroom mirror, with a colleague cleaning the glass shower door behind her";
const HERO_MEDIA = {
  desktop: "(min-width: 1024px)",
  tablet: "(min-width: 640px) and (max-width: 1023px)",
  mobile: "(max-width: 639px)",
};

/** One crop per breakpoint; each is preloaded only where its media query matches. */
function HeroPicture() {
  const common = { alt: HERO_ALT, fetchPriority: "high" as const, loading: "eager" as const };
  const desktop = getImageProps({ ...common, src: "/images/home/hero-desktop.webp", width: 1080, height: 1264, sizes: "(min-width: 1280px) 540px, 45vw" }).props;
  const tablet = getImageProps({ ...common, src: "/images/home/hero-tablet.webp", width: 1600, height: 1200, sizes: "100vw" }).props;
  const { srcSet: mobileSrcSet, ...mobile } = getImageProps({ ...common, src: "/images/home/hero-mobile.webp", width: 1200, height: 828, sizes: "100vw" }).props;

  for (const [img, media] of [[desktop, HERO_MEDIA.desktop], [tablet, HERO_MEDIA.tablet], [{ ...mobile, srcSet: mobileSrcSet }, HERO_MEDIA.mobile]] as const) {
    preload(img.src, { as: "image", imageSrcSet: img.srcSet, imageSizes: img.sizes, fetchPriority: "high", media });
  }

  return (
    <picture>
      <source media={HERO_MEDIA.desktop} srcSet={desktop.srcSet} sizes={desktop.sizes} width={desktop.width} height={desktop.height} />
      <source media={HERO_MEDIA.tablet} srcSet={tablet.srcSet} sizes={tablet.sizes} width={tablet.width} height={tablet.height} />
      {/* eslint-disable-next-line jsx-a11y/alt-text -- getImageProps supplies src, sizes and alt */}
      <img {...mobile} srcSet={mobileSrcSet} />
    </picture>
  );
}

function CheckIcon() {
  return <Check className={s.check} strokeWidth={2.4} aria-hidden="true" />;
}

function PhoneLink() {
  return (
    <ContactLink contactMethod="phone" href={PHONE_HREF} className={`${s.btn} ${s.btnQuiet}`}>
      <Phone className={s.ico} aria-hidden="true" />
      {PHONE_LABEL}
    </ContactLink>
  );
}

function EmailLink() {
  return (
    <ContactLink contactMethod="email" href={`mailto:${EMAIL}`} className={`${s.btn} ${s.btnQuiet}`}>
      <Mail className={s.ico} aria-hidden="true" />
      {EMAIL}
    </ContactLink>
  );
}

const PRIMARY = `${s.btn} ${s.btnPrimary}`;
const OUTLINE = `${s.btn} ${s.btnOutline}`;
const PRICE_LABEL = "Get your instant price";

function Stars({ count }: { count: number }) {
  return (
    <div className={s.stars}>
      <span className="sr-only">Rated {count} out of 5</span>
      {[1, 2, 3, 4, 5].map((n) => (
        <Star key={n} className={n > count ? s.starOff : undefined} fill="currentColor" strokeWidth={0} aria-hidden="true" />
      ))}
    </div>
  );
}

function ReviewCard({ review }: { review: Review }) {
  return (
    <figure className={s.review}>
      <Stars count={review.stars} />
      <blockquote>“{review.text}”</blockquote>
      <figcaption className={s.reviewFooter}>
        <span className={s.avatar} aria-hidden="true">{review.name.charAt(0)}</span>
        <div className={s.reviewMeta}>
          <strong>{review.name} · {review.town}</strong>
          <span>{review.service}</span>
        </div>
      </figcaption>
    </figure>
  );
}

export function HomePage() {
  return (
    <main id="main" className={`${figtree.variable} ${s.hp}`}>
      <section className={s.hero} aria-labelledby="home-h1">
        <div className={`${s.wrap} ${s.heroGrid}`}>
          <div className={s.heroMedia}>
            <div className={s.heroPhoto}>
              <HeroPicture />
            </div>
            <FounderChip src={FOUNDER_IMAGE} />
          </div>
          <div className={s.heroText}>
            <p className={s.kicker}>From Ormond Beach to Edgewater</p>
            <h1 id="home-h1">Home and vacation rental cleaning in Volusia County</h1>
            <p className={s.heroLede}>
              Standard and Deep cleans for your home, and a clean after every guest checkout for your
              Airbnb or VRBO. See your price online before you book.
            </p>
            <div className={s.heroCta}>
              <BookButton label={PRICE_LABEL} className={PRIMARY} />
              <p className={s.heroLabel}>Rather talk it through first?</p>
              <div className={s.heroContact}>
                <PhoneLink />
                <EmailLink />
              </div>
            </div>
            <ul className={s.trust}>
              <li><ShieldCheck className={s.check} aria-hidden="true" />Insured</li>
              <li><CheckIcon />Upfront prices</li>
              <li><CheckIcon />Written checklist</li>
              <li><CheckIcon />Before &amp; after photos</li>
            </ul>
          </div>
        </div>
      </section>

      <section className={s.paths} aria-labelledby="home-paths-h">
        <div className={s.wrap}>
          <div className={s.pathsHead}>
            <h2 id="home-paths-h">Choose the clean you need</h2>
            <p>Homes and vacation rentals, cleaned to the same written checklist.</p>
          </div>
          <div className={s.pathsGrid}>
            <article className={s.path}>
              <Image
                src="/images/home/rental.webp"
                width={1350}
                height={900}
                sizes="(min-width: 1200px) 564px, (min-width: 768px) 50vw, 100vw"
                alt="A guest-ready bedroom with a made bed, folded turquoise towels and palms outside the window"
              />
              <div className={s.pathBody}>
                <p className={s.pathFor}>For Airbnb &amp; VRBO hosts</p>
                <h3>Vacation rental cleaning</h3>
                <p>Connect your booking calendar once. A clean is scheduled after each guest checks out.</p>
                <ul>
                  <li><CheckIcon />Beds made and towels replaced to your instructions</li>
                  <li><CheckIcon />Laundry and hot tub care available</li>
                  <li><CheckIcon />Save 10% on a 3-month plan, 15% on 6 months</li>
                </ul>
                <BookButton label="Price my rental cleaning" className={OUTLINE} service="vacation_rental_subscription" />
              </div>
            </article>
            <article className={s.path}>
              <Image
                src="/images/home/home.webp"
                width={1350}
                height={900}
                sizes="(min-width: 1200px) 564px, (min-width: 768px) 50vw, 100vw"
                alt="A bright, freshly cleaned kitchen with white cabinets and a clear island"
              />
              <div className={s.pathBody}>
                <p className={s.pathFor}>For homeowners</p>
                <h3>One-time home cleans</h3>
                <p>A Standard or Deep clean of your home, on a date you choose. No subscription.</p>
                <ul>
                  <li><CheckIcon />One clean, one price, paid up front</li>
                  <li><CheckIcon />Morning or early-afternoon arrival windows</li>
                  <li><CheckIcon />Book at least 48 hours ahead</li>
                </ul>
                <BookButton label="Price my home clean" className={OUTLINE} service="residential_one_time" />
              </div>
            </article>
          </div>
        </div>
      </section>

      <section className={s.reviews} aria-labelledby="home-reviews-h">
        <div className={`${s.wrap} ${s.reviewsLayout}`}>
          <div className={s.reviewsHead}>
            <h2 id="home-reviews-h">Testimonials</h2>
            <p className={s.reviewsIntro}>From hosts and homeowners we clean for.</p>
          </div>
          <ReviewsCarousel label="Testimonials, scroll sideways for more">
            {REVIEWS.map((review) => <ReviewCard key={review.name} review={review} />)}
          </ReviewsCarousel>
        </div>
      </section>

      <section className={s.why} aria-labelledby="home-why-h">
        <div className={`${s.wrap} ${s.whyGrid}`}>
          <div className={s.whyPhoto}>
            <Image
              src="/images/home/towels.webp"
              width={1000}
              height={1000}
              sizes="(min-width: 1200px) 380px, (min-width: 1024px) 33vw, 100vw"
              alt="Freshly folded towels stacked on a made bed"
            />
          </div>
          <div>
            <h2 id="home-why-h">What you can count on</h2>
            <p className={s.whyIntro}>The same four things on every clean, whether it&apos;s your home or your rental.</p>
            <div className={s.whyTiles}>
              <div className={s.whyTile}>
                <span className={s.whyIco} aria-hidden="true"><Tag /></span>
                <h3>Your price, before you book</h3>
                <p>Worked out from your bedrooms, bathrooms and size. No surprise bills.</p>
              </div>
              <div className={s.whyTile}>
                <span className={s.whyIco} aria-hidden="true"><ClipboardCheck /></span>
                <h3>A written checklist</h3>
                <p>Room by room, the same way every time, so nothing gets skipped.</p>
              </div>
              <div className={s.whyTile}>
                <span className={s.whyIco} aria-hidden="true"><Camera /></span>
                <h3>Before-and-after photos</h3>
                <p>See the finished rooms in your job report, even when you&apos;re not there.</p>
              </div>
              <div className={s.whyTile}>
                <span className={s.whyIco} aria-hidden="true"><ShieldCheck /></span>
                <h3>Insured</h3>
                <p>Every clean is booked with an insured local business.</p>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className={s.how} aria-labelledby="home-how-h">
        <div className={s.wrap}>
          <h2 id="home-how-h">How it works</h2>
          <ol>
            <li>
              <h3>Get your price</h3>
              <p>Answer a few questions about your home or rental and see your price online. Or call, and we&apos;ll walk you through it.</p>
            </li>
            <li>
              <h3>Pick a date, or connect your calendar</h3>
              <p>Home cleans go on a day you choose. Rental cleans are scheduled after each guest checks out.</p>
            </li>
            <li>
              <h3>We clean, you see the result</h3>
              <p>Your cleaner follows the checklist and leaves before-and-after photos in your job report.</p>
            </li>
          </ol>
          <div className={s.howCta}>
            <BookButton label={PRICE_LABEL} className={PRIMARY} />
          </div>
        </div>
      </section>

      <section className={s.founder} aria-labelledby="home-founder-h">
        <div className={s.wrap}>
          <div className={s.founderCard}>
            <div className={s.founderPhoto}>
              <Image
                src={FOUNDER_IMAGE}
                width={340}
                height={340}
                sizes="(min-width: 1024px) 340px, (min-width: 768px) 268px, 200px"
                alt="Ceenami, founder of CleanNami"
              />
            </div>
            <div className={s.founderText}>
              <p className={s.kicker}>Who&apos;s behind CleanNami</p>
              <h2 id="home-founder-h">Built by a local host, for hosts and homes</h2>
              <blockquote>
                <p>
                  “I&apos;m Ceenami, and I own a vacation rental here in Volusia County. After dealing with missed
                  cleans and last-minute stress, I started CleanNami so hosts and homeowners can count on a careful
                  clean, done the same way every time, with no surprises. It&apos;s what I use on my own property
                  today.”
                </p>
              </blockquote>
              <p className={s.founderSign}>— Ceenami, Founder</p>
              <div className={s.founderActions}>
                <SetupCallButton className={OUTLINE} />
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className={s.faq} aria-labelledby="home-faq-h">
        <div className={`${s.wrap} ${s.faqGrid}`}>
          <div>
            <h2 id="home-faq-h">Frequently asked questions</h2>
          </div>
          <div>
            {FAQS.map((faq, i) => (
              <details key={faq.question} open={i === 0}>
                <summary>{faq.question}</summary>
                <p>{faq.answer}</p>
              </details>
            ))}
          </div>
        </div>
      </section>

      <section className={s.close} aria-labelledby="home-close-h">
        <div className={`${s.wrap} ${s.closeInner}`}>
          <div>
            <h2 id="home-close-h">Ready when you are</h2>
            <p>Get your price online now, or call or email and we&apos;ll help you choose.</p>
          </div>
          <div className={s.closeActions}>
            <BookButton label={PRICE_LABEL} className={PRIMARY} />
            <PhoneLink />
            <EmailLink />
          </div>
        </div>
      </section>
    </main>
  );
}
