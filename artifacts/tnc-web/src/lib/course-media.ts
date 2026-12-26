export const BATCH_THUMBNAIL_URL = "https://temp.tncnursing.site/zxkai-thumbnail.webp";

const THUMB = (id: string) => `https://images.unsplash.com/${id}?auto=format&fit=crop&w=800&q=70`;

const TOPIC_THUMBNAILS: { match: RegExp; url: string }[] = [
  { match: /norcet/i, url: THUMB("photo-1576091160399-112ba8d25d1d") },
  { match: /aiims/i, url: THUMB("photo-1579154204601-01588f351e67") },
  { match: /esic/i, url: THUMB("photo-1584515933487-779824d29309") },
  { match: /cho|community|phc|public health/i, url: THUMB("photo-1516841273335-e39b37888115") },
  { match: /dsssb|ruhs|state/i, url: THUMB("photo-1551601651-2a8555f1a136") },
  { match: /obg|obstet|gynec|midwif|maternity/i, url: THUMB("photo-1622253692010-333f2da6031d") },
  { match: /pedia|child|paediat/i, url: THUMB("photo-1631217868264-e5b90bb7e133") },
  { match: /pharma|drug|medication/i, url: THUMB("photo-1585435557343-3b092031a831") },
];

const FALLBACK_THUMBNAILS = [
  THUMB("photo-1587351021759-3e566b6af7cc"),
  THUMB("photo-1581595220892-b0739db3ba8c"),
  THUMB("photo-1550831107-1553da8c8464"),
  THUMB("photo-1580281658223-9b93f18ae9ae"),
  THUMB("photo-1519494026892-80bbd2d6fd0d"),
  THUMB("photo-1666214280557-f1b5022eb634"),
  THUMB("photo-1631815589968-fdb09a223b1e"),
  THUMB("photo-1532938911079-1b06ac7ceec7"),
  THUMB("photo-1530026186672-2cd00ffc50fe"),
  THUMB("photo-1512678080530-7760d81faba6"),
  THUMB("photo-1559757148-5c350d0d3c56"),
  THUMB("photo-1505751172876-fa1923c5c528"),
];

export function getCourseThumbnail(
  course: { name?: string | null; imageUrl?: string | null },
  position = 0,
): string {
  if (course.imageUrl) return course.imageUrl;

  const name = course.name ?? "";
  for (const topic of TOPIC_THUMBNAILS) {
    if (topic.match.test(name)) return topic.url;
  }

  return FALLBACK_THUMBNAILS[position % FALLBACK_THUMBNAILS.length];
}
