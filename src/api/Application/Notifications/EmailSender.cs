using MailKit;
using MailKit.Net.Smtp;
using MailKit.Security;
using Microsoft.Extensions.Options;
using MimeKit;

namespace DmarcAnalyzer.Api.Application.Notifications;

/// <summary>Outbound notification mail — see <see cref="EmailSender"/>.</summary>
public interface IEmailSender
{
    /// <summary>Whether an SMTP relay is configured at all.</summary>
    bool IsConfigured { get; }

    /// <summary>
    /// Sends one plain-text message. Returns false when delivery is unconfigured or
    /// failed — delivery problems never throw; only cancellation propagates.
    /// </summary>
    Task<bool> SendAsync(IReadOnlyCollection<string> to, string subject, string body, CancellationToken ct)
        => SendAsync(to, subject, body, htmlBody: null, ct);

    /// <summary>
    /// Sends one message, as <c>multipart/alternative</c> when <paramref name="htmlBody"/>
    /// is given. The text part is always sent: it is what a text-only client, a filter
    /// and a screen reader set to plain text actually read.
    /// </summary>
    Task<bool> SendAsync(
        IReadOnlyCollection<string> to, string subject, string textBody, string? htmlBody, CancellationToken ct);
}

/// <summary>
/// SMTP delivery via MailKit (already a dependency for IMAP ingestion).
///
/// Deliberately never throws: a failed notification must not take down the worker
/// pass that produced it, and an unconfigured relay should degrade to logging
/// rather than erroring — a self-hosted install may legitimately not have SMTP.
/// </summary>
public sealed class EmailSender(IOptions<EmailOptions> options, ILogger<EmailSender> logger) : IEmailSender
{
    private readonly EmailOptions _options = options.Value;

    /// <inheritdoc />
    public bool IsConfigured => _options.IsConfigured;

    /// <inheritdoc />
    public async Task<bool> SendAsync(
        IReadOnlyCollection<string> to, string subject, string textBody, string? htmlBody, CancellationToken ct)
    {
        var recipients = to.Where(x => !string.IsNullOrWhiteSpace(x)).Distinct().ToList();
        if (recipients.Count == 0)
        {
            return false;
        }

        if (!IsConfigured)
        {
            logger.LogInformation(
                "Email not configured (Email:Host / Email:FromAddress); would have sent \"{Subject}\" to {Count} recipient(s)",
                subject, recipients.Count);
            return false;
        }

        try
        {
            var message = new MimeMessage();
            message.From.Add(new MailboxAddress(_options.FromName, _options.FromAddress));
            if (!string.IsNullOrWhiteSpace(_options.ReplyToAddress))
            {
                message.ReplyTo.Add(new MailboxAddress(_options.FromName, _options.ReplyToAddress));
            }

            foreach (var address in recipients)
            {
                message.To.Add(MailboxAddress.Parse(address));
            }
            message.Subject = subject;
            message.Body = htmlBody is null
                ? new TextPart("plain") { Text = textBody }
                : new BodyBuilder { TextBody = textBody, HtmlBody = htmlBody }.ToMessageBody();

            using var client = new SmtpClient();
            await client.ConnectAsync(
                _options.Host,
                _options.Port,
                _options.UseStartTls ? SecureSocketOptions.StartTls : SecureSocketOptions.Auto,
                ct);

            if (!string.IsNullOrWhiteSpace(_options.Username))
            {
                await client.AuthenticateAsync(_options.Username, _options.Password, ct);
            }

            await client.SendAsync(message, ct);
            await client.DisconnectAsync(true, ct);

            logger.LogInformation("Sent \"{Subject}\" to {Count} recipient(s)", subject, recipients.Count);
            return true;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogError(ex, "Failed to send \"{Subject}\" to {Count} recipient(s)", subject, recipients.Count);
            return false;
        }
    }
}
