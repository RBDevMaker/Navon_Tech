const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, PutCommand, GetCommand, ScanCommand, UpdateCommand, DeleteCommand } = require('@aws-sdk/lib-dynamodb');

const client = new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1' });
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.DYNAMODB_TABLE || 'CompanyDataTable';

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Content-Type': 'application/json'
};

// ---------- who is calling (Cognito authorizer claims) ----------
// Matches the role matrix: Admin can view employee details (not salary);
// HR, Security and SuperAdmin can view everything and edit other profiles.
const READ_ALL_GROUPS = ['admin', 'hr', 'security', 'superadmin'];
const EDIT_OTHERS_GROUPS = ['hr', 'security', 'superadmin'];
const SALARY_GROUPS = ['hr', 'security', 'superadmin'];
// Fields an employee may NOT change on their own profile (HR-managed).
const HR_MANAGED_FIELDS = ['salary', 'startDate', 'manager', 'employmentType', 'billableStatus', 'contractAssignment', 'contractName', 'employeeId', 'employeeGroup'];
// What a regular employee can see about coworkers (matches the directory: name, email, title, department, location, photo).
const DIRECTORY_FIELDS = ['PK', 'SK', 'employeeId', 'name', 'preferredName', 'title', 'department', 'location', 'profilePicture', 'showInDirectory', 'showTitleInDirectory', 'employmentType', 'active'];

function callerFrom(event) {
    const claims = event.requestContext?.authorizer?.claims;
    if (!claims) return null;
    let groups = claims['cognito:groups'] || [];
    if (typeof groups === 'string') groups = groups.replace(/[[\]]/g, '').split(/[,\s]+/);
    groups = groups.map(g => String(g).trim().toLowerCase()).filter(Boolean);
    const email = String(claims.email || '').trim().toLowerCase();
    const has = (list) => groups.some(g => list.includes(g));
    return { email, groups, readAll: has(READ_ALL_GROUPS), editOthers: has(EDIT_OTHERS_GROUPS), seeSalary: has(SALARY_GROUPS) };
}

// Only work-email profiles count. A personal email is stored on the work profile (personalEmail), never as its own profile.
const isWorkId = (id) => /^[^\s@]+@navontech\.com$/i.test(String(id || '').trim());
const workPkOnly = (item) => isWorkId(String(item.PK || '').replace(/^EMPLOYEE#/, ''));
const isSelf = (caller, employeeId, item) => {
    const id = String(employeeId || '').toLowerCase();
    return !!caller.email && (id === caller.email || String(item?.employeeId || '').toLowerCase() === caller.email);
};

function forCaller(caller, item, self) {
    if (!item) return item;
    if (self || caller.readAll) {
        if (self || caller.seeSalary) return item;
        const { salary, ...rest } = item;
        return rest;
    }
    const out = {};
    DIRECTORY_FIELDS.forEach(f => { if (item[f] !== undefined) out[f] = item[f]; });
    // Coworkers only ever see the work address, never a personal email.
    const work = String(item.employeeId || '').toLowerCase();
    out.email = work.endsWith('@navontech.com') ? work : '';
    if (!item.showTitleInDirectory) delete out.title;
    return out;
}

const deny = (msg) => ({ statusCode: 403, headers: CORS_HEADERS, body: JSON.stringify({ error: msg || 'You do not have permission to do that.' }) });

exports.handler = async (event) => {

    // Handle CORS preflight
    if (event.httpMethod === 'OPTIONS') {
        return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: ''
        };
    }

    try {
        const path = event.path || event.rawPath || '';
        const method = event.httpMethod || event.requestContext?.http?.method;
        
        // Get employee ID from path parameters or path
        const employeeId = event.pathParameters?.employeeId 
            ? decodeURIComponent(event.pathParameters.employeeId)
            : (() => {
                const pathParts = path.split('/');
                const rawId = pathParts[pathParts.length - 1];
                return decodeURIComponent(rawId);
            })();

        const caller = callerFrom(event);
        if (!caller) {
            return { statusCode: 401, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Please sign in.' }) };
        }

        switch (method) {
            case 'GET':
                if (employeeId && employeeId !== 'profiles') {
                    // Get single profile
                    return await getProfile(employeeId, caller);
                } else {
                    // Get all profiles
                    return await getAllProfiles(caller);
                }
            
            case 'POST': {
                const newId = (() => { try { const b = JSON.parse(event.body || '{}'); return b.employeeId || b.email; } catch (e) { return ''; } })();
                if (!isWorkId(newId)) return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Profiles must use the @navontech.com work email. Add a personal email in the Personal email field instead.' }) };
            }
                // Create new profile (HR / Security / SuperAdmin)
                if (!caller.editOthers) {
                    // Admin may add brand-new employees (not overwrite existing ones, no salary).
                    if (!caller.groups.includes('admin')) return deny('Only Admin, HR, Security or SuperAdmin can add employees.');
                    const body = JSON.parse(event.body || '{}');
                    delete body.salary;
                    if (await profileExists(body.employeeId || body.email)) return deny('That employee already exists. Only HR can edit existing profiles.');
                    return await createProfile(body);
                }
                return await createProfile(JSON.parse(event.body));
            
            case 'PUT': {
                if (!isWorkId(employeeId)) return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Profiles must use the @navontech.com work email. Add a personal email in the Personal email field instead.' }) };
                // Update existing profile: yourself, or anyone if HR / Security / SuperAdmin
                const data = JSON.parse(event.body || '{}');
                if (!caller.editOthers) {
                    if (isSelf(caller, employeeId)) {
                        HR_MANAGED_FIELDS.forEach(f => { delete data[f]; });
                    } else if (caller.groups.includes('admin') && !(await profileExists(employeeId))) {
                        // Admin adding a brand-new employee through the Add Employee form (no salary).
                        delete data.salary;
                    } else {
                        return deny('You can only edit your own profile.');
                    }
                }
                return await updateProfile(employeeId, data);
            }
            
            case 'DELETE':
                // Delete profile (soft delete)
                if (!caller.editOthers) return deny('Only HR, Security or SuperAdmin can remove employees.');
                return await deleteProfile(employeeId);
            
            default:
                return {
                    statusCode: 405,
                    headers: CORS_HEADERS,
                    body: JSON.stringify({ error: 'Method not allowed' })
                };
        }
    } catch (error) {
        console.error('Error:', error);
        return {
            statusCode: 500,
            headers: CORS_HEADERS,
            body: JSON.stringify({
                error: 'Internal server error',
                message: error.message
            })
        };
    }
};

async function profileExists(employeeId) {
    const id = String(employeeId || '').trim();
    if (!id) return false;
    const r = await docClient.send(new GetCommand({ TableName: TABLE_NAME, Key: { PK: `EMPLOYEE#${id}`, SK: 'PROFILE' } }));
    return !!r.Item;
}
async function getProfile(employeeId, caller) {
    try {
        const params = {
            TableName: TABLE_NAME,
            Key: {
                PK: `EMPLOYEE#${employeeId}`,
                SK: 'PROFILE'
            }
        };

        const result = await docClient.send(new GetCommand(params));

        const self = isSelf(caller, employeeId, result.Item);
        // Coworkers who opted out of the directory look the same as "not found" to regular employees.
        if (!result.Item || (!self && !caller.readAll && !result.Item.showInDirectory)) {
            return {
                statusCode: 404,
                headers: CORS_HEADERS,
                body: JSON.stringify({ error: 'Profile not found' })
            };
        }

        return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify(forCaller(caller, result.Item, self))
        };
    } catch (error) {
        console.error('Error getting profile:', error);
        throw error;
    }
}

async function getAllProfiles(caller) {
    try {
        // First, scan ALL employee profiles (including inactive) to clean up duplicates
        const allParams = {
            TableName: TABLE_NAME,
            FilterExpression: 'begins_with(PK, :pk) AND SK = :sk',
            ExpressionAttributeValues: {
                ':pk': 'EMPLOYEE#',
                ':sk': 'PROFILE'
            }
        };

        const allResult = await docClient.send(new ScanCommand(allParams));
        const allItems = allResult.Items || [];

        // Find and delete URL-encoded duplicates (PK contains %)
        const toDelete = allItems.filter(item => (item.PK || '').includes('%'));
        for (const item of toDelete) {
            try {
                await docClient.send(new DeleteCommand({
                    TableName: TABLE_NAME,
                    Key: { PK: item.PK, SK: item.SK }
                }));
                console.log('Deleted encoded duplicate:', item.PK);
            } catch (err) {
                console.error('Failed to delete duplicate:', item.PK, err);
            }
        }

        // Now return only active, non-encoded profiles
        const activeProfiles = allItems
            .filter(item => item.active === true && !(item.PK || '').includes('%') && workPkOnly(item))
            .filter(item => caller.readAll || item.showInDirectory || isSelf(caller, item.employeeId, item))
            .map(item => forCaller(caller, item, isSelf(caller, item.employeeId, item)));

        return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify({
                profiles: activeProfiles,
                count: activeProfiles.length
            })
        };
    } catch (error) {
        console.error('Error getting all profiles:', error);
        throw error;
    }
}

async function createProfile(profileData) {
    try {
        const employeeId = profileData.employeeId || profileData.email;
        const timestamp = new Date().toISOString();

        const item = {
            PK: `EMPLOYEE#${employeeId}`,
            SK: 'PROFILE',
            employeeId,
            name: profileData.name || '',
            email: profileData.email || '',
            phone: profileData.phone || '',
            department: profileData.department || '',
            title: profileData.title || '',
            location: profileData.location || '',
            emergencyContact: profileData.emergencyContact || '',
            emergencyPhone: profileData.emergencyPhone || '',
            profilePicture: profileData.profilePicture || '',
            employeeGroup: profileData.employeeGroup || '',
            // HR-managed fields
            salary: profileData.salary || '',
            startDate: profileData.startDate || '',
            manager: profileData.manager || '',
            // Employment type fields
            employmentType: profileData.employmentType || 'Employee',
            billableStatus: profileData.billableStatus || 'Billable',
            contractAssignment: profileData.contractAssignment || '',
            contractName: profileData.contractName || '',
            // Personal information
            personalEmail: profileData.personalEmail || '',
            address: profileData.address || '',
            city: profileData.city || '',
            state: profileData.state || '',
            zip: profileData.zip || '',
            emergencyRelationship: profileData.emergencyRelationship || '',
            birthdate: profileData.birthdate || '',
            gender: profileData.gender || '',
            // Additional information
            dietaryAllergy: profileData.dietaryAllergy || '',
            shirtSize: profileData.shirtSize || '',
            // Metadata
            showInDirectory: profileData.showInDirectory || false,
            showTitleInDirectory: profileData.showTitleInDirectory || false,
            createdAt: timestamp,
            updatedAt: timestamp,
            active: true
        };

        const params = {
            TableName: TABLE_NAME,
            Item: item
        };

        await docClient.send(new PutCommand(params));

        return {
            statusCode: 201,
            headers: CORS_HEADERS,
            body: JSON.stringify({
                message: 'Profile created successfully',
                profile: item
            })
        };
    } catch (error) {
        console.error('Error creating profile:', error);
        throw error;
    }
}

async function updateProfile(employeeId, profileData) {
    try {
        const timestamp = new Date().toISOString();

        // Build update expression dynamically
        const updateExpressions = [];
        const expressionAttributeNames = {};
        const expressionAttributeValues = {};

        const fields = [
            'employeeId', 'name', 'email', 'phone', 'department', 'title', 'location',
            'emergencyContact', 'emergencyPhone', 'profilePicture', 'employeeGroup',
            'salary', 'startDate', 'manager',
            'employmentType', 'billableStatus', 'contractAssignment', 'contractName',
            'personalEmail', 'address', 'city', 'state', 'zip', 'emergencyRelationship', 'birthdate', 'gender',
            'dietaryAllergy', 'shirtSize',
            'contractorType', 'taxClassification', 'entityType', 'singleMemberLLC',
            'llcOwnerName', 'businessLegalName', 'dbaName', 'usPersonOrCompany',
            'showInDirectory',
            'showTitleInDirectory'
        ];

        fields.forEach(field => {
            if (profileData[field] !== undefined) {
                updateExpressions.push(`#${field} = :${field}`);
                expressionAttributeNames[`#${field}`] = field;
                expressionAttributeValues[`:${field}`] = profileData[field];
            }
        });

        // Always update the timestamp
        updateExpressions.push('#updatedAt = :updatedAt');
        expressionAttributeNames['#updatedAt'] = 'updatedAt';
        expressionAttributeValues[':updatedAt'] = timestamp;

        // Always ensure active is true on update
        updateExpressions.push('#active = :active');
        expressionAttributeNames['#active'] = 'active';
        expressionAttributeValues[':active'] = true;

        const params = {
            TableName: TABLE_NAME,
            Key: {
                PK: `EMPLOYEE#${employeeId}`,
                SK: 'PROFILE'
            },
            UpdateExpression: `SET ${updateExpressions.join(', ')}`,
            ExpressionAttributeNames: expressionAttributeNames,
            ExpressionAttributeValues: expressionAttributeValues,
            ReturnValues: 'ALL_NEW'
        };

        const result = await docClient.send(new UpdateCommand(params));

        return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify({
                message: 'Profile updated successfully',
                profile: result.Attributes
            })
        };
    } catch (error) {
        console.error('Error updating profile:', error);
        throw error;
    }
}

async function deleteProfile(employeeId) {
    try {
        // Soft delete - just mark as inactive
        const params = {
            TableName: TABLE_NAME,
            Key: {
                PK: `EMPLOYEE#${employeeId}`,
                SK: 'PROFILE'
            },
            UpdateExpression: 'SET active = :active, updatedAt = :updatedAt',
            ExpressionAttributeValues: {
                ':active': false,
                ':updatedAt': new Date().toISOString()
            },
            ReturnValues: 'ALL_NEW'
        };

        await docClient.send(new UpdateCommand(params));

        return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify({
                message: 'Profile deleted successfully'
            })
        };
    } catch (error) {
        console.error('Error deleting profile:', error);
        throw error;
    }
}
