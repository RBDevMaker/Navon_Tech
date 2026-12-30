const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, PutCommand, GetCommand, QueryCommand, UpdateCommand, DeleteCommand, ScanCommand } = require('@aws-sdk/lib-dynamodb');
const { S3Client, DeleteObjectCommand } = require('@aws-sdk/client-s3');

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);
const s3Client = new S3Client({});

const TABLE_NAME = 'ResumeMetadata';
const S3_BUCKET = process.env.S3_BUCKET || 'navon-tech-images';

// CORS headers
const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Content-Type': 'application/json'
};

// ---------- permissions ----------
// The ATS (resumes, candidates) is for HR, Security and SuperAdmin.
// Regular employees can submit a referral and see the status of their own referrals only.
const ATS_GROUPS = ['hr', 'security', 'superadmin'];
const DIRECTORY_TABLE = process.env.DIRECTORY_TABLE;
const REFERRAL_FIELDS = ['resumeId', 'candidateName', 'position', 'stage', 'receivedDate', 'hiredDate', 'notes'];

function callerFrom(event) {
    const claims = event.requestContext?.authorizer?.claims;
    if (!claims) return null;
    let groups = claims['cognito:groups'] || [];
    if (typeof groups === 'string') groups = groups.replace(/[[\]]/g, '').split(/[,\s]+/);
    groups = groups.map(g => String(g).trim().toLowerCase()).filter(Boolean);
    return { email: String(claims.email || '').trim().toLowerCase(), staff: groups.some(g => ATS_GROUPS.includes(g)) };
}

const deny = (msg) => ({ statusCode: 403, headers, body: JSON.stringify({ error: msg || 'You do not have permission to do that.' }) });

// Names the caller goes by (from their directory profile), used to match "Employee Referral from <name>".
async function callerNames(caller) {
    const names = new Set();
    if (!DIRECTORY_TABLE || !caller.email) return names;
    try {
        const r = await docClient.send(new GetCommand({ TableName: DIRECTORY_TABLE, Key: { PK: `EMPLOYEE#${caller.email}`, SK: 'PROFILE' } }));
        [r.Item?.name, r.Item?.preferredName].forEach(n => { if (n && String(n).trim()) names.add(String(n).trim().toLowerCase()); });
    } catch (e) { console.error('profile lookup failed', e.name); }
    return names;
}

function referredByCaller(item, caller, names) {
    const notes = String(item?.notes || '');
    if (!notes.includes('Employee Referral')) return false;
    if (caller.email && notes.toLowerCase().includes(caller.email)) return true;
    const m = notes.match(/Employee Referral from ([^(.]+)/);
    return !!m && names.has(m[1].trim().toLowerCase());
}

const referralView = (item) => Object.fromEntries(REFERRAL_FIELDS.filter(f => item[f] !== undefined).map(f => [f, item[f]]));

async function scanAll() {
    const items = [];
    let ExclusiveStartKey;
    do {
        const r = await docClient.send(new ScanCommand({ TableName: TABLE_NAME, ExclusiveStartKey }));
        items.push(...(r.Items || []));
        ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
}

exports.handler = async (event) => {

    // Handle OPTIONS request for CORS
    if (event.httpMethod === 'OPTIONS') {
        return {
            statusCode: 200,
            headers,
            body: ''
        };
    }

    try {
        const path = event.path;
        const method = event.httpMethod;
        const body = event.body ? JSON.parse(event.body) : {};

        const caller = callerFrom(event);
        if (!caller) return { statusCode: 401, headers, body: JSON.stringify({ error: 'Please sign in.' }) };

        // Regular employees: their own referrals only
        if (!caller.staff) {
            if (method === 'GET' && path.includes('/resumes')) {
                const names = await callerNames(caller);
                const mine = (await scanAll()).filter(i => referredByCaller(i, caller, names)).map(referralView);
                return { statusCode: 200, headers, body: JSON.stringify({ resumes: mine, count: mine.length }) };
            }
            if (method === 'GET' && path.includes('/resume/')) {
                const resumeId = decodeURIComponent(path.split('/').pop());
                const r = await docClient.send(new QueryCommand({ TableName: TABLE_NAME, KeyConditionExpression: 'resumeId = :id', ExpressionAttributeValues: { ':id': resumeId } }));
                const item = r.Items?.[0];
                if (!item || !referredByCaller(item, caller, await callerNames(caller))) return deny();
                return { statusCode: 200, headers, body: JSON.stringify(referralView(item)) }; // same shape as the staff response
            }
            if (method === 'POST' && path.includes('/resume')) {
                // Submitting a referral: always starts as a new candidate.
                const s3Key = String(body.s3Key || '');
                return await createResume({
                    candidateName: body.candidateName, email: body.email, phone: body.phone,
                    position: body.position, department: body.department, notes: body.notes, experience: body.experience,
                    stage: 'New', isFavorite: false, favoriteNotified: '',
                    s3Key: /^Resumes\/[^/]+$/.test(s3Key) ? s3Key : ''
                });
            }
            return deny('Only HR, Security or SuperAdmin can change candidates.');
        }

        // Route requests
        if (method === 'GET' && path.includes('/resumes')) {
            return await listResumes(event.queryStringParameters);
        } else if (method === 'GET' && path.includes('/resume/')) {
            const resumeId = path.split('/').pop();
            return await getResume(resumeId);
        } else if (method === 'POST' && path.includes('/resume')) {
            return await createResume(body);
        } else if (method === 'PUT' && path.includes('/resume/')) {
            const resumeId = path.split('/').pop();
            return await updateResume(resumeId, body);
        } else if (method === 'DELETE' && path.includes('/resume/')) {
            const resumeId = path.split('/').pop();
            return await deleteResume(resumeId, event.queryStringParameters);
        }

        return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ error: 'Route not found' })
        };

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

// List all resumes with optional filters
async function listResumes(queryParams = {}) {
    try {
        const { department, stage, limit = 50 } = queryParams;

        let command;

        if (department) {
            // Query by department using GSI
            command = new QueryCommand({
                TableName: TABLE_NAME,
                IndexName: 'DepartmentIndex',
                KeyConditionExpression: 'department = :dept',
                ExpressionAttributeValues: {
                    ':dept': department
                },
                Limit: parseInt(limit),
                ScanIndexForward: false // Most recent first
            });
        } else if (stage) {
            // Query by stage using GSI
            command = new QueryCommand({
                TableName: TABLE_NAME,
                IndexName: 'StageIndex',
                KeyConditionExpression: 'stage = :stage',
                ExpressionAttributeValues: {
                    ':stage': stage
                },
                Limit: parseInt(limit),
                ScanIndexForward: false
            });
        } else {
            // Scan all resumes
            command = new ScanCommand({
                TableName: TABLE_NAME,
                Limit: parseInt(limit)
            });
        }

        const response = await docClient.send(command);

        return {
            statusCode: 200,
            headers,
            body: JSON.stringify({
                resumes: response.Items || [],
                count: response.Items?.length || 0
            })
        };

    } catch (error) {
        console.error('Error listing resumes:', error);
        throw error;
    }
}

// Get a single resume by ID
async function getResume(resumeId) {
    try {
        // We need to query since we don't have the sort key
        const command = new QueryCommand({
            TableName: TABLE_NAME,
            KeyConditionExpression: 'resumeId = :id',
            ExpressionAttributeValues: {
                ':id': resumeId
            }
        });

        const response = await docClient.send(command);

        if (!response.Items || response.Items.length === 0) {
            return {
                statusCode: 404,
                headers,
                body: JSON.stringify({ error: 'Resume not found' })
            };
        }

        return {
            statusCode: 200,
            headers,
            body: JSON.stringify(response.Items[0])
        };

    } catch (error) {
        console.error('Error getting resume:', error);
        throw error;
    }
}

// Create a new resume entry
async function createResume(data) {
    try {
        const resumeId = `resume-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
        
        // Use provided receivedDate or default to current date
        let receivedDate;
        if (data.receivedDate) {
            // Convert YYYY-MM-DD to ISO string (set to noon UTC to avoid timezone issues)
            receivedDate = new Date(data.receivedDate + 'T12:00:00.000Z').toISOString();
        } else {
            receivedDate = new Date().toISOString();
        }

        const resume = {
            resumeId,
            receivedDate,
            candidateName: data.candidateName,
            email: data.email,
            phone: data.phone || '',
            position: data.position,
            department: data.department,
            stage: data.stage || 'New',
            s3Key: data.s3Key || '',
            notes: data.notes || '',
            experience: data.experience || '',
            isFavorite: data.isFavorite || false,
            favoriteNotified: data.favoriteNotified || '',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        };

        const command = new PutCommand({
            TableName: TABLE_NAME,
            Item: resume
        });

        await docClient.send(command);

        return {
            statusCode: 201,
            headers,
            body: JSON.stringify({
                message: 'Resume created successfully',
                resume
            })
        };

    } catch (error) {
        console.error('Error creating resume:', error);
        throw error;
    }
}

// Update a resume entry
async function updateResume(resumeId, data) {
    try {
        // First get the existing resume to get the receivedDate (sort key)
        const getCommand = new QueryCommand({
            TableName: TABLE_NAME,
            KeyConditionExpression: 'resumeId = :id',
            ExpressionAttributeValues: {
                ':id': resumeId
            }
        });

        const getResponse = await docClient.send(getCommand);

        if (!getResponse.Items || getResponse.Items.length === 0) {
            return {
                statusCode: 404,
                headers,
                body: JSON.stringify({ error: 'Resume not found' })
            };
        }

        const existingResume = getResponse.Items[0];

        // Build update expression
        const updateExpressions = [];
        const expressionAttributeNames = {};
        const expressionAttributeValues = {};

        const updatableFields = ['candidateName', 'email', 'phone', 'position', 'department', 'stage', 's3Key', 'notes', 'experience', 'interviewerNotes', 'receivedDate', 'hiredDate', 'bonusNotified', 'bonus180Notified', 'bonusPaid90', 'bonusPaid180', 'isFavorite', 'favoriteNotified', 'archiveReason'];

        updatableFields.forEach(field => {
            if (data[field] !== undefined) {
                updateExpressions.push(`#${field} = :${field}`);
                expressionAttributeNames[`#${field}`] = field;
                expressionAttributeValues[`:${field}`] = data[field];
            }
        });

        if (updateExpressions.length === 0) {
            return {
                statusCode: 400,
                headers,
                body: JSON.stringify({ error: 'No fields to update' })
            };
        }

        // Add updatedAt
        updateExpressions.push('#updatedAt = :updatedAt');
        expressionAttributeNames['#updatedAt'] = 'updatedAt';
        expressionAttributeValues[':updatedAt'] = new Date().toISOString();

        const command = new UpdateCommand({
            TableName: TABLE_NAME,
            Key: {
                resumeId: resumeId,
                receivedDate: existingResume.receivedDate
            },
            UpdateExpression: `SET ${updateExpressions.join(', ')}`,
            ExpressionAttributeNames: expressionAttributeNames,
            ExpressionAttributeValues: expressionAttributeValues,
            ReturnValues: 'ALL_NEW'
        });

        const response = await docClient.send(command);

        return {
            statusCode: 200,
            headers,
            body: JSON.stringify({
                message: 'Resume updated successfully',
                resume: response.Attributes
            })
        };

    } catch (error) {
        console.error('Error updating resume:', error);
        throw error;
    }
}

// Delete a resume entry
async function deleteResume(resumeId, queryParams) {
    try {
        // First get the resume to get the receivedDate (sort key)
        const getCommand = new QueryCommand({
            TableName: TABLE_NAME,
            KeyConditionExpression: 'resumeId = :id',
            ExpressionAttributeValues: {
                ':id': resumeId
            }
        });

        const getResponse = await docClient.send(getCommand);

        if (!getResponse.Items || getResponse.Items.length === 0) {
            return {
                statusCode: 404,
                headers,
                body: JSON.stringify({ error: 'Resume not found' })
            };
        }

        const existingResume = getResponse.Items[0];

        // Delete file from S3 only if deleteFile=true (security users)
        if (existingResume.s3Key && queryParams?.deleteFile === 'true') {
            try {
                await s3Client.send(new DeleteObjectCommand({
                    Bucket: S3_BUCKET,
                    Key: existingResume.s3Key
                }));
                console.log('Deleted S3 file:', existingResume.s3Key);
            } catch (s3Error) {
                console.error('Failed to delete S3 file:', s3Error);
            }
        }

        const command = new DeleteCommand({
            TableName: TABLE_NAME,
            Key: {
                resumeId: resumeId,
                receivedDate: existingResume.receivedDate
            }
        });

        await docClient.send(command);

        return {
            statusCode: 200,
            headers,
            body: JSON.stringify({
                message: 'Resume deleted successfully'
            })
        };

    } catch (error) {
        console.error('Error deleting resume:', error);
        throw error;
    }
}
