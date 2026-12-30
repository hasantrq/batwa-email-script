# Batwa email script

This is the script you copy into your own Google account when you connect your
bank emails to [Batwa](https://www.batwa.app). It is published so that anyone can
read it and check what it does.

## What it does

- It looks in your Gmail for emails from the banks you choose in Batwa, and only those.
- It saves a copy of those emails, and their PDF statements, in a private folder
  called "Batwa Bridge" in your own Google Drive.
- It gives them to the Batwa app on your phone when the app asks.

The copy runs in your Google account, as you. Batwa does not run it and cannot sign in to it.

## What it cannot do

- It cannot send, change or delete an email. Google gives it permission to read only.
- It cannot contact any other website. It does not ask Google for that permission.
- It does not hand your emails to someone who only has your script's link. The app
  and your script share a long random key, and a request without it is refused.

## The permissions Google asks you for

| Google's permission | Why |
|---|---|
| Read your Gmail | To find emails from the banks you chose. Google has no permission for "only these senders", so the script limits itself. |
| Google Drive | To keep the "Batwa Bridge" folder. Google words this as all of your Drive. The script works only in the folder it made. |
| Run when you are not there | To check for new emails on a timer. |
| See your email address | To make sure it is running as you. |

## Check your own copy

Open your copy at [script.google.com](https://script.google.com) and compare it with the
files in `src`. They should be the same.

## Stop it or remove it

1. In Batwa, disconnect Bank emails. The timer stops.
2. At [script.google.com](https://script.google.com), delete your copy.
3. In Google Drive, delete the "Batwa Bridge" folder.
4. At [myaccount.google.com/connections](https://myaccount.google.com/connections), remove its access.

## Found a problem?

Please write to support@batwa.app before you post a security problem in public.

## Licence

GNU General Public License v3.0. You may use, change and share the script. If you share
a changed version, you must share its source under the same licence. The name Batwa and its logo are
not part of the licence.
