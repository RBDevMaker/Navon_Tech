const { S3Client, PutObjectCommand, DeleteObjectCommand, ListObjectsV2Command, CopyObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');

const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const s3Client = new S3Client({ region: process.env.AWS_REGION || 'us-east-1' });
const BUCKET_NAME = process.env.S3_BUCKET_NAME || 'navon-tech-images';
const REGION = process.env.AWS_REGION || 'us-east-1';

// Files in these folders are not readable from the internet. The portal gets a short-lived private link instead.
const PRIVATE_PREFIXES = ['Documents/', 'Resumes/', 'HR-Shared-Documents/', 'test/'];
const LINK_SECONDS = 2 * 60 * 60; // private links work for 2 hours
const isPrivateKey = (key) => PRIVATE_PREFIXES.some(p => String(key || '').startsWith(p));
const publicUrl = (key) => `https://${BUCKET_NAME}.s3.${REGION}.amazonaws.com/${key}`;
async function urlFor(key) {
    if (!isPrivateKey(key)) return publicUrl(key);
    return getSignedUrl(s3Client, new GetObjectCommand({ Bucket: BUCKET_NAME, Key: key }), { expiresIn: LINK_SECONDS });
}
const keyFromUrlOrKey = (v) => {
    const s = String(v || '');
    if (s.includes('amazonaws.com')) return decodeURIComponent(new URL(s).pathname.substring(1));
    return s.replace(/^\/+/, '');
};

// ---------- permissions ----------
// HR, Admin, Security and SuperAdmin can do everything. Regular employees can:
//  - list / read the employee document folders
//  - upload their own profile picture (Team-Directory/profile-<their email>-...)
//  - upload a resume for a referral (Resumes/)
const STAFF_GROUPS = ['hr', 'admin', 'security', 'superadmin'];
const EMPLOYEE_READ_PREFIXES = ['Documents/EmployeeHandbook/', 'Documents/Benefits/', 'Documents/HRForms/', 'Documents/HR-Documents/', 'Documents/Shared-Resources/'];
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
const RESUME_TYPES = ['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'];
const MAX_EMPLOYEE_UPLOAD = 6 * 1024 * 1024;

function callerFrom(event) {
    const claims = event.requestContext?.authorizer?.claims;
    if (!claims) return null;
    let groups = claims['cognito:groups'] || [];
    if (typeof groups === 'string') groups = groups.replace(/[[\]]/g, '').split(/[,\s]+/);
    groups = groups.map(g => String(g).trim().toLowerCase()).filter(Boolean);
    return { email: String(claims.email || '').trim().toLowerCase(), staff: groups.some(g => STAFF_GROUPS.includes(g)), merch: groups.includes('merchmanager') };
}

const cleanKey = (k) => String(k || '').replace(/^\/+/, '');
const isOwnProfilePicture = (key, email) => !!email && key.toLowerCase().startsWith(`team-directory/profile-${email}-`);
const canEmployeeRead = (key) => EMPLOYEE_READ_PREFIXES.some(p => key.startsWith(p));

exports.handler = async (event) => {
    const headers = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type,Authorization',
        'Access-Control-Allow-Methods': 'POST, OPTIONS'
    };

    // Handle preflight OPTIONS request
    if (event.httpMethod === 'OPTIONS') {
        return {
            statusCode: 200,
            headers,
            body: ''
        };
    }

    try {
        const caller = callerFrom(event);
        if (!caller) {
            return { statusCode: 401, headers, body: JSON.stringify({ error: 'Please sign in.' }) };
        }
        const forbidden = { statusCode: 403, headers, body: JSON.stringify({ error: 'You do not have permission to do that.' }) };

        const body = JSON.parse(event.body);
        const { action, fileName, folder, fileContent, contentType, fileUrl, prefix } = body;

        // Regular employees: only the actions and folders listed above.
        if (!caller.staff) {
            if (action === 'list') {
                const p = cleanKey(prefix);
                if (!canEmployeeRead(p)) {
                    return { statusCode: 200, headers, body: JSON.stringify({ folders: [], files: [], prefix: prefix || '' }) };
                }
            } else if (action === 'getFile') {
                if (!canEmployeeRead(cleanKey(body.key || body.s3Key))) return forbidden;
            } else if (action === 'presign') {
                const k = keyFromUrlOrKey(body.key || body.fileUrl);
                if (!canEmployeeRead(k) && !isOwnProfilePicture(k, caller.email)) return forbidden;
            } else if (action === 'upload') {
                const size = Buffer.byteLength(String(fileContent || ''), 'base64');
                if (size > MAX_EMPLOYEE_UPLOAD) return forbidden;
                if (cleanKey(folder) === 'Team-Directory' && IMAGE_TYPES.includes(contentType) && caller.email) {
                    // Profile picture: the server picks the name so it is always tied to the signed-in employee.
                    const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' }[contentType];
                    body.folder = 'Team-Directory';
                    body.fileName = `profile-${caller.email}-${Date.now()}.${ext}`;
                } else {
                    const key = cleanKey(`${folder}/${fileName}`);
                    const okResume = /^Resumes\/[^/]+$/.test(key) && RESUME_TYPES.includes(contentType);
                    // Team Gear Managers may add files to Shared Resources (and nowhere else in Documents/).
                    const okShared = caller.merch && /^Documents\/Shared-Resources\/[^/]+$/.test(key);
                    if ((!okResume && !okShared) || key.includes('..')) return forbidden;
                }
            } else if (action === 'delete') {
                let key = String(fileUrl || '');
                if (key.includes('amazonaws.com')) key = decodeURIComponent(new URL(key).pathname.substring(1));
                if (!isOwnProfilePicture(cleanKey(key), caller.email)) return forbidden;
            } else {
                return forbidden;
            }
        }

        if (action === 'list') {
            // List folders and files in S3
            const listParams = {
                Bucket: BUCKET_NAME,
                Prefix: prefix || '',
                Delimiter: '/'
            };

            const data = await s3Client.send(new ListObjectsV2Command(listParams));

            // Extract folders (CommonPrefixes) and files (Contents)
            const folders = (data.CommonPrefixes || []).map(p => ({
                name: p.Prefix.replace(prefix || '', '').replace('/', ''),
                type: 'folder',
                prefix: p.Prefix
            }));

            const files = (await Promise.all((data.Contents || []).map(async obj => ({
                name: obj.Key.split('/').pop(),
                key: obj.Key,
                size: obj.Size,
                lastModified: obj.LastModified,
                type: 'file',
                url: await urlFor(obj.Key)
            })))).filter(f => f.name); // Filter out folder markers

            return {
                statusCode: 200,
                headers,
                body: JSON.stringify({
                    folders,
                    files,
                    prefix: prefix || ''
                })
            };
        } else if (action === 'upload') {
            // Upload file to S3
            const s3Key = `${body.folder}/${body.fileName}`;
            
            // Convert base64 to buffer
            const fileBuffer = Buffer.from(fileContent, 'base64');
            
            const uploadParams = {
                Bucket: BUCKET_NAME,
                Key: s3Key,
                Body: fileBuffer,
                ContentType: contentType,
                ContentDisposition: contentType === 'application/pdf' ? 'inline' : undefined
            };

            await s3Client.send(new PutObjectCommand(uploadParams));

            const fileUrl = await urlFor(s3Key);

            return {
                statusCode: 200,
                headers,
                body: JSON.stringify({
                    message: 'File uploaded successfully',
                    url: fileUrl,
                    key: s3Key
                })
            };
        } else if (action === 'delete') {
            // Delete file from S3
            // Extract S3 key from URL
            let s3Key = fileUrl;
            if (fileUrl.includes('amazonaws.com')) {
                const url = new URL(fileUrl);
                s3Key = decodeURIComponent(url.pathname.substring(1)); // Remove leading slash and decode
            }

            const deleteParams = {
                Bucket: BUCKET_NAME,
                Key: s3Key
            };

            await s3Client.send(new DeleteObjectCommand(deleteParams));

            return {
                statusCode: 200,
                headers,
                body: JSON.stringify({
                    message: 'File deleted successfully',
                    key: s3Key
                })
            };
        } else if (action === 'move') {
            // Move file from one folder to another (e.g., Team-Directory to Inactive-Employees)
            const { sourceKey, destinationFolder } = body;
            
            if (!sourceKey || !destinationFolder) {
                return {
                    statusCode: 400,
                    headers,
                    body: JSON.stringify({ error: 'sourceKey and destinationFolder are required for move action' })
                };
            }
            
            // Extract filename from source key
            const fileName = sourceKey.split('/').pop();
            const destinationKey = `${destinationFolder}/${fileName}`;
            
            // Copy the file to new location
            const copyParams = {
                Bucket: BUCKET_NAME,
                CopySource: `${BUCKET_NAME}/${sourceKey}`,
                Key: destinationKey
            };
            
            await s3Client.send(new CopyObjectCommand(copyParams));
            
            // Delete the original file
            const deleteParams = {
                Bucket: BUCKET_NAME,
                Key: sourceKey
            };
            
            await s3Client.send(new DeleteObjectCommand(deleteParams));
            
            const newFileUrl = await urlFor(destinationKey);
            
            return {
                statusCode: 200,
                headers,
                body: JSON.stringify({
                    message: 'File moved successfully',
                    oldKey: sourceKey,
                    newKey: destinationKey,
                    newUrl: newFileUrl
                })
            };
        } else if (action === 'presign') {
            // Fresh private link for one file (used when a link in the page has expired, or from an email link)
            const key = keyFromUrlOrKey(body.key || body.fileUrl);
            if (!key || key.includes('..')) return { statusCode: 400, headers, body: JSON.stringify({ error: 'key is required' }) };
            return { statusCode: 200, headers, body: JSON.stringify({ url: await urlFor(key), key }) };
        } else if (action === 'getFile') {
            // Get file content from S3 (for reading HTML summaries etc.)
            const s3Key = body.key || body.s3Key;
            if (!s3Key) {
                return { statusCode: 400, headers, body: JSON.stringify({ error: 'key is required' }) };
            }
            const getResponse = await s3Client.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: s3Key }));
            if (body.encoding === 'base64') {
                // Binary files (e.g. Word resumes) for in-portal preview; keep under the Lambda response limit.
                if ((getResponse.ContentLength || 0) > 4.5 * 1024 * 1024) {
                    return { statusCode: 413, headers, body: JSON.stringify({ error: 'File is too large to preview. Please download it instead.' }) };
                }
                const bytes = await getResponse.Body.transformToByteArray();
                return { statusCode: 200, headers, body: JSON.stringify({ content: Buffer.from(bytes).toString('base64'), encoding: 'base64', key: s3Key }) };
            }
            const content = await getResponse.Body.transformToString();
            return {
                statusCode: 200,
                headers,
                body: JSON.stringify({ content, key: s3Key })
            };
        } else {
            return {
                statusCode: 400,
                headers,
                body: JSON.stringify({ error: 'Invalid action. Use "list", "upload", "delete", "move", "presign", or "getFile"' })
            };
        }
    } catch (error) {
        console.error('Error:', error);
        return {
            statusCode: 500,
            headers,
            body: JSON.stringify({
                error: 'Internal server error',
                message: error.message
            })
        };
    }
};
