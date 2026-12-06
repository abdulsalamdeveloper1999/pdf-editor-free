// Old and www hosts move permanently to https://pdfowner.com, keeping the path and query.
const OLD = new Set(["pdf.asdevify.uk", "www.pdfowner.com"]);

export const onRequest = ({ request, next }) => {
  const url = new URL(request.url);
  if (!OLD.has(url.hostname)) return next();
  url.hostname = "pdfowner.com";
  return Response.redirect(url.toString(), 301);
};
