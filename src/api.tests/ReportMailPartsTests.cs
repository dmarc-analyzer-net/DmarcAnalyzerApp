using System.IO.Compression;
using System.Text;
using DmarcAnalyzer.Api.Application.Ingestion;
using DmarcAnalyzer.Api.Application.Reports;
using Microsoft.Extensions.Logging.Abstractions;
using MimeKit;
using Xunit;

namespace DmarcAnalyzer.Api.Tests;

/// <summary>
/// Which parts of a report mail reach the extractor.
/// <para>
/// Every message here is raw MIME text, parsed the way a mailbox fetch parses it, not built
/// with MimeKit's object model. The bug this pins was in how a header was interpreted, and the
/// object model makes it too easy to build a part that never existed on the wire — setting
/// <c>FileName</c> on a part quietly adds <c>Content-Disposition: attachment</c>, which is
/// exactly the header the senders in question leave out.
/// </para>
/// </summary>
public sealed class ReportMailPartsTests
{
    private const string Report =
        """<?xml version="1.0"?><feedback><report_metadata><org_name>acme</org_name></report_metadata></feedback>""";

    private static string GzipBase64()
    {
        using var compressed = new MemoryStream();
        using (var gzip = new GZipStream(compressed, CompressionLevel.SmallestSize, leaveOpen: true))
        {
            gzip.Write(Encoding.UTF8.GetBytes(Report));
        }

        return Convert.ToBase64String(compressed.ToArray());
    }

    private static MimeMessage Parse(params string[] lines)
    {
        var headers = new[]
        {
            "From: noreply@reporter.test",
            "To: rua@acme.test",
            "Subject: Report domain: acme.test",
            "Message-ID: <report-1@reporter.test>",
            "Date: Fri, 13 Nov 2026 00:00:00 +0000",
            "MIME-Version: 1.0",
        };

        var raw = string.Join("\r\n", headers.Concat(lines));
        return MimeMessage.Load(new MemoryStream(Encoding.ASCII.GetBytes(raw)));
    }

    /// <summary>A multipart/mixed message: a text note, then one part with the given headers.</summary>
    private static MimeMessage WithReportPart(params string[] partHeaders)
        => Parse(
            [
                "Content-Type: multipart/mixed; boundary=\"b\"",
                "",
                "--b",
                "Content-Type: text/plain; charset=us-ascii",
                "",
                "This is an aggregate report.",
                "--b",
                .. partHeaders,
                "Content-Transfer-Encoding: base64",
                "",
                GzipBase64(),
                "--b--",
                "",
            ]);

    [Fact]
    public void AnAttachmentIsStillACandidate()
    {
        var mail = WithReportPart(
            "Content-Type: application/gzip",
            "Content-Disposition: attachment; filename=\"reporter.test!acme.test!1!2.xml.gz\"");

        var part = Assert.Single(ReportMailParts.Candidates(mail));
        Assert.Equal("application/gzip", part.ContentType.MimeType);
    }

    /// <summary>
    /// The shape from the field. MimeKit's own <c>Attachments</c> is asserted empty too, so
    /// this test also records why the old code skipped it.
    /// </summary>
    [Fact]
    public void AnInlineReportIsACandidate()
    {
        var mail = WithReportPart(
            "Content-Type: application/gzip; name=\"reporter.test!acme.test!1!2.xml.gz\"",
            "Content-Disposition: inline; filename=\"reporter.test!acme.test!1!2.xml.gz\"");

        Assert.Empty(mail.Attachments);
        var part = Assert.Single(ReportMailParts.Candidates(mail));
        Assert.Equal("application/gzip", part.ContentType.MimeType);
    }

    [Fact]
    public void AReportWithNoDispositionHeaderIsACandidateByName()
    {
        var mail = WithReportPart(
            "Content-Type: application/octet-stream; name=\"reporter.test!acme.test!1!2.xml.gz\"");

        Assert.Empty(mail.Attachments);
        Assert.Single(ReportMailParts.Candidates(mail));
    }

    [Fact]
    public void AReportWithNeitherDispositionNorNameIsACandidateByType()
    {
        var mail = WithReportPart("Content-Type: application/gzip");

        Assert.Empty(mail.Attachments);
        Assert.Single(ReportMailParts.Candidates(mail));
    }

    [Fact]
    public void ASinglePartMessageWhoseBodyIsTheReportIsACandidate()
    {
        var mail = Parse(
            "Content-Type: application/gzip; name=\"reporter.test!acme.test!1!2.xml.gz\"",
            "Content-Transfer-Encoding: base64",
            "",
            GzipBase64(),
            "");

        Assert.Empty(mail.Attachments);
        Assert.Single(ReportMailParts.Candidates(mail));
    }

    [Fact]
    public void TheMessagesOwnTextIsNotACandidate()
    {
        var mail = Parse(
            "Content-Type: multipart/alternative; boundary=\"b\"",
            "",
            "--b",
            "Content-Type: text/plain; charset=us-ascii",
            "",
            "No report here.",
            "--b",
            "Content-Type: text/html; charset=us-ascii",
            "",
            "<p>No report here.</p>",
            "--b--",
            "");

        Assert.Empty(ReportMailParts.Candidates(mail));
    }

    /// <summary>
    /// An HTML mail's inline images are named parts too. An SVG starts with <c>&lt;</c>, which
    /// the extractor reads as DMARC XML, so letting it through would turn every such message
    /// into a parse failure.
    /// </summary>
    [Theory]
    [InlineData("image/svg+xml", "logo.svg")]
    [InlineData("image/png", "logo.png")]
    [InlineData("text/html", "message.html")]
    // A report-shaped type does not rescue a name that is not report-shaped: a sender that
    // labels everything octet-stream would otherwise let the SVG straight back in.
    [InlineData("application/octet-stream", "logo.svg")]
    public void ANamedInlinePartThatIsNotAReportIsNotACandidate(string contentType, string fileName)
    {
        var mail = WithReportPart(
            $"Content-Type: {contentType}",
            $"Content-Disposition: inline; filename=\"{fileName}\"");

        Assert.Empty(ReportMailParts.Candidates(mail));
    }

    /// <summary>
    /// A bounce is the non-report mail a RUA mailbox gets most of. Its status part and the
    /// returned original are not reports, and handing over the original would mean extracting
    /// from someone else's message.
    /// </summary>
    [Fact]
    public void ABouncesStatusPartAndReturnedOriginalAreNotCandidates()
    {
        var mail = Parse(
            "Content-Type: multipart/report; report-type=delivery-status; boundary=\"b\"",
            "",
            "--b",
            "Content-Type: text/plain",
            "",
            "Delivery failed.",
            "--b",
            "Content-Type: message/delivery-status",
            "",
            "Reporting-MTA: dns; mx.acme.test",
            "",
            "Final-Recipient: rfc822; nobody@acme.test",
            "Action: failed",
            "Status: 5.1.1",
            "",
            "--b",
            "Content-Type: message/rfc822",
            "",
            "From: someone@acme.test",
            "Subject: hello",
            "",
            "hi",
            "--b--",
            "");

        Assert.Empty(ReportMailParts.Candidates(mail));
    }

    /// <summary>
    /// The end of the path the sync loop takes: an inline part reaches the extractor and comes
    /// out as a DMARC payload, so the change is not only that it is selected.
    /// </summary>
    [Fact]
    public async Task AnInlineReportExtractsToADmarcPayload()
    {
        var mail = WithReportPart(
            "Content-Type: application/gzip",
            "Content-Disposition: inline; filename=\"reporter.test!acme.test!1!2.xml.gz\"");

        var part = Assert.Single(ReportMailParts.Candidates(mail));
        var extracted = await ReportPayloadExtractor.ExtractAsync(
            part, new ReportPayloadLimits(1024 * 1024, 1024 * 1024, 8), NullLogger.Instance, CancellationToken.None);

        var payload = Assert.Single(extracted.Payloads);
        Assert.Equal(ReportPayloadKind.DmarcAggregateXml, payload.Kind);
    }

    [Fact]
    public void DescribeNamesEachPartsTypeDispositionAndName()
    {
        var mail = WithReportPart(
            "Content-Type: image/png",
            "Content-Disposition: inline; filename=\"logo.png\"");

        Assert.Equal(
            "text/plain | image/png; inline; name=logo.png",
            ReportMailParts.Describe(mail));
    }
}
