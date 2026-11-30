using MimeKit;

namespace DmarcAnalyzer.Api.Application.Ingestion;

/// <summary>
/// Which parts of a report mail are worth handing to <see cref="ReportPayloadExtractor"/>.
/// <para>
/// Not <see cref="MimeMessage.Attachments"/>, which is what this used to be, and the
/// difference lost real reports. MimeKit counts a part as an attachment only when it carries
/// <c>Content-Disposition: attachment</c>. Report senders do not all send one: some mark the
/// <c>.xml.gz</c> as <c>inline</c>, some send no disposition header at all, and some make the
/// compressed report the whole body of a single-part message. A mail client shows every one
/// of those as an attachment, so the mailbox looks normal — while the sync pass counted the
/// message as scanned, found nothing to extract, and moved its checkpoint past it without a
/// failure or a log line.
/// </para>
/// <para>
/// So the disposition header is treated as one signal among several rather than as the gate.
/// A part is a candidate when it is an attachment, when its file name ends the way a report's
/// does, or — for a part with no file name at all — when its content type is one reports are
/// sent as.
/// </para>
/// <para>
/// Not "any part that names a file", which reads as the simpler rule and would be wrong. An
/// HTML mail's inline logo is named, and the extractor classifies anything whose first byte is
/// <c>&lt;</c> as DMARC XML — so an inline <c>logo.svg</c>, or a named HTML body, would be
/// parsed as a report and counted as a parse failure on every such message. Attachments keep
/// the old, unconditional treatment: that is what they always had, and narrowing it now would
/// be a second behaviour change riding on this one.
/// </para>
/// <para>
/// A name, once given, is the whole answer for a non-attachment part: the content type is not
/// consulted as a fallback. A sender that labels everything <c>application/octet-stream</c>
/// would otherwise let that same <c>logo.svg</c> back in through the type check.
/// </para>
/// <para>
/// Like <see cref="MimeMessage.Attachments"/>, this does not descend into an attached
/// <c>message/rfc822</c>: that part is handed over whole when it is an attachment, as before,
/// and the extractor decides what it is.
/// </para>
/// </summary>
public static class ReportMailParts
{
    /// <summary>
    /// Content types reports arrive as. Consulted only for parts that are neither attachments
    /// nor named, where the sender left the type as its only description of the part. <c>application/octet-stream</c> is here because it is what a sender that does not
    /// know better labels a gzip file.
    /// </summary>
    private static readonly HashSet<string> ReportContentTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        "application/gzip",
        "application/x-gzip",
        "application/zip",
        "application/x-zip",
        "application/x-zip-compressed",
        "application/xml",
        "text/xml",
        "application/json",
        "application/tlsrpt+gzip",
        "application/tlsrpt+json",
        "application/octet-stream",
    };

    /// <summary>
    /// File name endings a report is sent under, compressed or not. A misnamed report still
    /// gets through when it is marked as an attachment, as it always did.
    /// </summary>
    private static readonly string[] ReportFileSuffixes = [".xml", ".json", ".gz", ".gzip", ".zip"];

    /// <summary>The parts of <paramref name="message"/> to try extracting reports from, in MIME order.</summary>
    public static IEnumerable<MimeEntity> Candidates(MimeMessage message)
        => message.BodyParts.Where(IsCandidate);

    /// <summary>
    /// Whether one body part should be handed to the extractor. Public for the tests, which
    /// pin the cases a real sender produced rather than only the message-level outcome.
    /// </summary>
    public static bool IsCandidate(MimeEntity part)
    {
        if (part.IsAttachment)
        {
            return true;
        }

        // A non-attachment message/rfc822 is a forwarded or bounced original, not a report.
        if (part is not MimePart)
        {
            return false;
        }

        var name = FileNameOf(part)?.Trim();
        if (!string.IsNullOrEmpty(name))
        {
            return ReportFileSuffixes.Any(suffix => name.EndsWith(suffix, StringComparison.OrdinalIgnoreCase));
        }

        return ReportContentTypes.Contains(part.ContentType?.MimeType ?? string.Empty);
    }

    /// <summary>
    /// A one-line summary of a message's parts — type, disposition and name of each — for the
    /// log line written when a message yields no report. It answers the question an operator
    /// actually has at that point, "what did the app see in this mail?", without having to
    /// fetch the message again; the archive, when enabled, still holds the full copy.
    /// </summary>
    public static string Describe(MimeMessage message)
    {
        var parts = message.BodyParts
            .Select(part =>
            {
                var description = part.ContentType?.MimeType ?? "unknown";
                if (part.ContentDisposition?.Disposition is { Length: > 0 } disposition)
                {
                    description += $"; {disposition}";
                }

                if (FileNameOf(part) is { Length: > 0 } name)
                {
                    description += $"; name={name}";
                }

                return description;
            })
            .ToList();

        return parts.Count == 0 ? "no body parts" : string.Join(" | ", parts);
    }

    private static string? FileNameOf(MimeEntity part)
        => part.ContentDisposition?.FileName ?? part.ContentType?.Name;
}
