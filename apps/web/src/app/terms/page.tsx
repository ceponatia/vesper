import type { Metadata } from "next";

export const metadata: Metadata = { title: "Terms of Service" };

const SECTIONS = [
  {
    title: "Who can use Vesper",
    paragraphs: [
      "Vesper is an AI-assisted game and creative service for adults. You must be at least 18 and old enough to enter this agreement where you live. These Terms apply when using Vesper, including its chat, character, image, and video features. Keep your account credentials secure.",
    ],
  },
  {
    title: "What you can create and share",
    paragraphs: [
      "You may use Vesper for lawful gameplay and creative work. Only submit or share material you have the right to use, including any permissions needed to use someone’s image, likeness, or voice. These rules apply to prompts, uploads, references, generated content, and anything you publish or share through Vesper.",
    ],
    rules: [
      { title: "Intimate content is limited to clearly fictional adults.", detail: "Do not use Vesper to create, request, upload, or share intimate material depicting an identifiable real person, including a public figure. This rule applies even if the person consents or the result would stay private. It covers altered photos, face swaps, and generated lookalikes." },
      { title: "Do not sexualize minors.", detail: "This includes real or fictional people depicted as under 18 or presented as minors, regardless of a stated age." },
      { title: null, detail: "Do not use Vesper to harass, threaten, extort, dox, impersonate someone deceptively, distribute someone’s private intimate material, or infringe another person’s rights." },
      { title: null, detail: "Do not bypass safety restrictions, abuse reporting tools, access accounts or data without permission, or interfere with the service." },
    ],
  },
  {
    title: "Your content and AI results",
    paragraphs: [
      "You keep the rights you already have in what you submit. You give us a nonexclusive license to process, store, and display your content as needed to provide the features you use, carry out your sharing choices, secure the service, enforce these Terms, and meet legal obligations. We may use service providers for those purposes. This license does not give us permission to use your content in advertising or to train models.",
      "As between you and Vesper, we do not claim ownership of your generated results. You may use them to the extent permitted by law, these Terms, any applicable model or feature-specific terms disclosed before use, and other people’s rights. Outputs may be similar to other users’ results and may not qualify for copyright protection. Review a result before relying on or sharing it. AI characters and generated statements can be inaccurate and are not professional advice.",
    ],
  },
  {
    title: "Privacy and sharing",
    paragraphs: [
      "Vesper may send prompts and references to model providers to run the features you use. Before sharing through Vesper, check who will be able to see your content. People who can view shared material may copy it, and removing it from Vesper may not remove copies saved elsewhere.",
    ],
  },
  {
    title: "Enforcement",
    paragraphs: [
      "We may block a request, restrict or remove content, or suspend or close an account for violations or to address a safety, security, or legal issue. We may act before giving notice when necessary to prevent harm or comply with law.",
    ],
  },
  {
    title: "Paid features, if offered",
    paragraphs: [
      "Before you buy, we’ll disclose the price and applicable credit, expiration, cancellation, and refund rules. If a plan renews automatically, we’ll disclose the renewal terms and how to cancel before you agree. Nothing here limits any refund or cancellation rights you have by law.",
    ],
  },
  {
    title: "Availability",
    paragraphs: [
      "Vesper and its model providers can change, and a generation may be blocked, fail, or take longer than expected. We don’t guarantee uninterrupted access or any particular result. Keep your own copies of work you want to preserve.",
    ],
  },
  {
    title: "Legal rights and changes to these Terms",
    paragraphs: [
      "To the extent permitted by law, Vesper is provided as available, without implied warranties. Nothing in these Terms limits rights or remedies that cannot legally be waived.",
      "Updates to these Terms carry a new effective date.",
    ],
  },
];

export default function TermsPage() {
  return (
    <main className="mx-auto w-full max-w-3xl px-4 py-8 sm:px-6 sm:py-12">
      <article aria-labelledby="terms-title">
        <header className="border-b border-ink-600 pb-6">
          <h1 id="terms-title" className="prose-display text-3xl text-paper-50">Vesper Terms of Service</h1>
          <dl className="mt-4 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-sm text-paper-300">
            <dt className="font-medium text-paper-100">Effective date</dt>
            <dd><time dateTime="2026-12-08">December 8, 2026</time></dd>
            <dt className="font-medium text-paper-100">Version</dt>
            <dd>1.0</dd>
            <dt className="font-medium text-paper-100">Operated by</dt>
            <dd>Snarebox, LLC</dd>
          </dl>
        </header>

        <div className="mt-6 space-y-7 text-sm leading-relaxed text-paper-300 sm:text-base">
          {SECTIONS.map((section, index) => (
            <section key={section.title} className="space-y-2">
              <h2 className="prose-display text-lg text-paper-50">{index + 1}. {section.title}</h2>
              {section.paragraphs.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
              {section.rules ? (
                <ul className="list-disc space-y-2 pl-5">
                  {section.rules.map((rule) => (
                    <li key={rule.detail}>
                      {rule.title ? <><strong className="text-paper-100">{rule.title}</strong>{" "}</> : null}
                      {rule.detail}
                    </li>
                  ))}
                </ul>
              ) : null}
            </section>
          ))}
        </div>
      </article>
    </main>
  );
}
