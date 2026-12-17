export interface DriveDocItem {
  id: string;
  name: string;
  modifiedTime?: string;
  webViewLink?: string;
}

export interface LoadedGoogleDoc {
  documentId: string;
  title: string;
  plainText: string;
  endIndex: number;
  webViewLink: string;
}

interface DocParagraphElement {
  textRun?: {
    content?: string;
  };
}

interface DocStructuralElement {
  endIndex?: number;
  paragraph?: {
    elements?: DocParagraphElement[];
  };
  table?: {
    tableRows?: Array<{
      tableCells?: Array<{
        content?: DocStructuralElement[];
      }>;
    }>;
  };
}

export class GoogleApiAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoogleApiAuthError";
  }
}

export class GoogleApiDisabledError extends Error {
  activationUrl: string;
  apiName: string;

  constructor(message: string, activationUrl: string, apiName: string) {
    super(message);
    this.name = "GoogleApiDisabledError";
    this.activationUrl = activationUrl;
    this.apiName = apiName;
  }
}

export function extractDocIdFromInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const urlMatch = trimmed.match(/\/document\/d\/([a-zA-Z0-9-_]+)/);
  if (urlMatch?.[1]) return urlMatch[1];
  if (/^[a-zA-Z0-9-_]{20,}$/.test(trimmed)) return trimmed;
  return null;
}

function extractPlainText(content: DocStructuralElement[] = []): {
  plainText: string;
  endIndex: number;
} {
  let text = "";
  let maxEndIndex = 1;

  const walk = (elements: DocStructuralElement[]) => {
    for (const el of elements) {
      if (typeof el.endIndex === "number" && el.endIndex > maxEndIndex) {
        maxEndIndex = el.endIndex;
      }
      if (el.paragraph?.elements) {
        for (const pe of el.paragraph.elements) {
          if (pe.textRun?.content) {
            text += pe.textRun.content;
          }
        }
      }
      if (el.table?.tableRows) {
        for (const row of el.table.tableRows) {
          for (const cell of row.tableCells ?? []) {
            if (cell.content) {
              walk(cell.content);
            }
          }
        }
      }
    }
  };

  walk(content);
  return {
    plainText: text.replace(/\n$/, ""),
    endIndex: maxEndIndex,
  };
}

function extractActivationUrl(rawMessage: string, details: unknown): string | null {
  if (Array.isArray(details)) {
    for (const item of details) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const meta = rec.metadata as Record<string, unknown> | undefined;
        if (typeof meta?.activationUrl === "string" && meta.activationUrl) {
          return meta.activationUrl;
        }
        const links = rec.links as Array<{ url?: string }> | undefined;
        const linkUrl = links?.find((l) => typeof l?.url === "string")?.url;
        if (linkUrl) return linkUrl;
      }
    }
  }
  const urlMatch = rawMessage.match(
    /https:\/\/console\.(?:developers|cloud)\.google\.com\/apis\/api\/[^\s)]+/i
  );
  return urlMatch?.[0] ?? null;
}

async function handleGoogleResponse(res: Response, fallbackMsg: string) {
  if (res.status === 401) {
    throw new GoogleApiAuthError(
      "សម័យចូលប្រើ Google របស់អ្នកបានផុតកំណត់។ សូមចុះឈ្មោះចូល Google ម្តងទៀត។"
    );
  }
  if (!res.ok) {
    let detail = fallbackMsg;
    try {
      const errJson = await res.json();
      const rawMessage =
        typeof errJson?.error?.message === "string"
          ? errJson.error.message
          : "";
      const details = errJson?.error?.details;
      const isDisabled =
        res.status === 403 &&
        (/has not been used in project .* before or it is disabled/i.test(
          rawMessage
        ) ||
          (Array.isArray(details) &&
            details.some(
              (d: unknown) =>
                Boolean(d) &&
                typeof d === "object" &&
                (d as Record<string, unknown>).reason === "SERVICE_DISABLED"
            )));

      if (isDisabled) {
        const activationUrl = extractActivationUrl(rawMessage, details) ?? "";
        const apiName = /drive\.googleapis\.com|Google Drive API/i.test(
          `${rawMessage} ${activationUrl}`
        )
          ? "Google Drive API"
          : /docs\.googleapis\.com|Google Docs API/i.test(
              `${rawMessage} ${activationUrl}`
            )
          ? "Google Docs API"
          : "Google API";
        throw new GoogleApiDisabledError(
          `មិនទាន់បានបើកប្រើ ${apiName} នៅក្នុង Google Cloud Project ទេ។ សូមបើក API នេះជាមុនសិន រួចរង់ចាំប៉ុន្មាននាទី ហើយចុច «សាកល្បងម្តងទៀត»។`,
          activationUrl,
          apiName
        );
      }

      if (rawMessage) {
        detail = rawMessage;
      }
    } catch (err) {
      if (err instanceof GoogleApiDisabledError) {
        throw err;
      }
      // ignore json parse failure
    }
    throw new Error(detail);
  }
  return res.json();
}

export async function listRecentGoogleDocs(
  accessToken: string
): Promise<DriveDocItem[]> {
  const query = encodeURIComponent(
    "mimeType='application/vnd.google-apps.document' and trashed=false"
  );
  const fields = encodeURIComponent("files(id,name,modifiedTime,webViewLink)");
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${query}&orderBy=modifiedTime%20desc&pageSize=20&fields=${fields}`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    }
  );
  const data = await handleGoogleResponse(
    res,
    "មិនអាចទាញយកបញ្ជីឯកសារ Google Docs ពី Google Drive បានទេ។"
  );
  return (data.files ?? []) as DriveDocItem[];
}

export async function createGoogleDoc(
  accessToken: string,
  title: string
): Promise<LoadedGoogleDoc> {
  const res = await fetch("https://docs.googleapis.com/v1/documents", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      title: title.trim() || "អត្ថបទវិភាគតួអង្គ និងបកប្រែ",
    }),
  });
  const doc = await handleGoogleResponse(
    res,
    "មិនអាចបង្កើត Google Doc ថ្មីបានទេ។"
  );
  const { plainText, endIndex } = extractPlainText(doc.body?.content ?? []);
  return {
    documentId: doc.documentId,
    title: doc.title,
    plainText,
    endIndex,
    webViewLink: `https://docs.google.com/document/d/${doc.documentId}/edit`,
  };
}

export async function getGoogleDoc(
  accessToken: string,
  documentId: string
): Promise<LoadedGoogleDoc> {
  const res = await fetch(
    `https://docs.googleapis.com/v1/documents/${encodeURIComponent(documentId)}`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    }
  );
  const doc = await handleGoogleResponse(
    res,
    "មិនអាចអានឯកសារ Google Doc នេះបានទេ។"
  );
  const { plainText, endIndex } = extractPlainText(doc.body?.content ?? []);
  return {
    documentId: doc.documentId,
    title: doc.title,
    plainText,
    endIndex,
    webViewLink: `https://docs.google.com/document/d/${doc.documentId}/edit`,
  };
}

export async function appendTextToGoogleDoc(
  accessToken: string,
  documentId: string,
  textToAppend: string
): Promise<void> {
  if (!textToAppend) return;
  const res = await fetch(
    `https://docs.googleapis.com/v1/documents/${encodeURIComponent(
      documentId
    )}:batchUpdate`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        requests: [
          {
            insertText: {
              text: textToAppend,
              endOfSegmentLocation: {},
            },
          },
        ],
      }),
    }
  );
  await handleGoogleResponse(
    res,
    "មិនអាចបញ្ជូនអត្ថបទទៅកាន់ Google Doc បានទេ។"
  );
}

export async function replaceGoogleDocContent(
  accessToken: string,
  documentId: string,
  newText: string
): Promise<void> {
  const current = await getGoogleDoc(accessToken, documentId);
  const requests: Array<Record<string, unknown>> = [];
  if (current.endIndex > 2) {
    requests.push({
      deleteContentRange: {
        range: {
          startIndex: 1,
          endIndex: current.endIndex - 1,
        },
      },
    });
  }
  if (newText.length > 0) {
    requests.push({
      insertText: {
        location: { index: 1 },
        text: newText,
      },
    });
  }
  if (requests.length === 0) return;
  const res = await fetch(
    `https://docs.googleapis.com/v1/documents/${encodeURIComponent(
      documentId
    )}:batchUpdate`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ requests }),
    }
  );
  await handleGoogleResponse(
    res,
    "មិនអាចធ្វើបច្ចុប្បន្នភាពអត្ថបទក្នុង Google Doc បានទេ។"
  );
}
