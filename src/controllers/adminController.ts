import { Request, Response } from "express";

import pool from '../db';

export const getInviteRequests = async (req: Request, resp: Response) => {
    try {
        const result = await pool.query(`
            SELECT request_id, name, email, status, invite_code, requested_at
            FROM invite_requests
            ORDER BY requested_at ASC
        `);

        resp.json(result.rows);

    } catch (error) {

        console.error(error);
        resp.status(500).json({
            error: "Unable to retrieve invite requests"
        });
    }
}

export const getDailyClicks = async (req: Request, resp: Response ) => {

    const {window} = req.query;
    try{

        const result = await pool.query(`
            WITH params AS (
                SELECT
                    (NOW() AT TIME ZONE 'America/Los_Angeles')::DATE AS today
            ),
                 date_range AS (
                     SELECT generate_series(
                                    CASE
                                        WHEN $1::INTEGER IS NULL THEN (
                SELECT MIN(
                    (clicked_at AT TIME ZONE 'America/Los_Angeles')::DATE
                )
                FROM tracking_clicks
            )
            ELSE today - ($1::INTEGER - 1)
                                        END,
                                    today,
                                    INTERVAL '1 day'
                                )::DATE AS day
            FROM params
                ),
                daily_clicks AS (
            SELECT
                (clicked_at AT TIME ZONE 'America/Los_Angeles')::DATE AS day,
                COUNT(*)::INTEGER AS clicks
            FROM tracking_clicks
                CROSS JOIN params
            WHERE (
                $1::INTEGER IS NULL
               OR clicked_at >= (
                (today - ($1::INTEGER - 1))::TIMESTAMP
                AT TIME ZONE 'America/Los_Angeles'
                )
                )
            GROUP BY day
                )
            SELECT
                TO_CHAR(d.day, 'YYYY-MM-DD') AS day,
    COALESCE(c.clicks, 0) AS clicks
            FROM date_range d
                LEFT JOIN daily_clicks c ON d.day = c.day
            ORDER BY d.day ASC;
        `, [window]);

        resp.json(result.rows);

    }catch(err){
        console.error(err);
        resp.status(500).json({
            error: "Unable to get daily clicks"
        });
    }
}

const ALL_PLATFORM_CLICKS = `
            select json_agg(t) from 
              ( SELECT
                pe.platform,
                COUNT(tc.published_event_id)::int AS click_count,
                ROUND(
                    COUNT(tc.published_event_id) * 100.0 /
                    NULLIF(SUM(COUNT(tc.published_event_id)) OVER (), 0),
                    1
                ) AS click_percentage
            FROM published_events pe
            LEFT JOIN tracking_clicks tc
                ON tc.published_event_id = pe.published_event_id
            GROUP BY pe.platform
            ORDER BY click_count DESC) t;
`;

const ALL_PLATFORM_CLICKS_30_DAYS = `
            select json_agg(t) from 
              ( SELECT
                pe.platform,
                COUNT(tc.published_event_id)::int AS click_count,
                ROUND(
                    COUNT(tc.published_event_id) * 100.0 /
                    NULLIF(SUM(COUNT(tc.published_event_id)) OVER (), 0),
                    1
                ) AS click_percentage
            FROM published_events pe
            LEFT JOIN tracking_clicks tc
                ON tc.published_event_id = pe.published_event_id
                    AND tc.clicked_at >= NOW() - INTERVAL '31 days'
            GROUP BY pe.platform
            ORDER BY click_count DESC) t;
`;

const PLATFORM_CLICKS_BY_USER = `
            select json_agg(t) from 
              (SELECT
                    pe.platform,
                    COUNT(tc.published_event_id)::int AS click_count,
                    ROUND(
                        COUNT(tc.published_event_id) * 100.0 /
                        NULLIF(
                            SUM(COUNT(tc.published_event_id)) OVER (),
                            0
                        ),
                        1
                    ) AS click_percentage
                FROM published_events pe
                JOIN events e
                    ON e.event_id = pe.event_id
                LEFT JOIN tracking_clicks tc
                    ON tc.published_event_id = pe.published_event_id
                WHERE e.user_id = $1
                GROUP BY pe.platform
                ORDER BY click_count DESC) t;
        
`;


const PLATFORM_CLICKS_BY_USER_30_DAYS = `
            select json_agg(t) from 
              (SELECT
                    pe.platform,
                    COUNT(tc.published_event_id)::int AS click_count,
                    ROUND(
                        COUNT(tc.published_event_id) * 100.0 /
                        NULLIF(
                            SUM(COUNT(tc.published_event_id)) OVER (),
                            0
                        ),
                        1
                    ) AS click_percentage
                FROM published_events pe
                JOIN events e
                    ON e.event_id = pe.event_id
                LEFT JOIN tracking_clicks tc
                    ON tc.published_event_id = pe.published_event_id
                        AND tc.clicked_at >= NOW() - INTERVAL '31 days'
               WHERE e.user_id = $1
                GROUP BY pe.platform
                ORDER BY click_count DESC) t;
        
`;
export const getPlatformClicks = async (req: Request, resp: Response) => {
    const { user_id } = req.params;
    const { window } = req.query;

    try {
        let result = null;
        if(user_id){
            result = await pool.query(window? PLATFORM_CLICKS_BY_USER_30_DAYS : PLATFORM_CLICKS_BY_USER, [user_id]);
        }else{
            result = await pool.query(window ? ALL_PLATFORM_CLICKS_30_DAYS: ALL_PLATFORM_CLICKS);
        }

        resp.json(result.rows[0].json_agg);

    } catch (error) {

        console.error(error);
        resp.status(500).json({
            error: "Unable to retrieve clicks"
        });
    }
}

const EVENT_CLICKS_TRACKING_START_DATE = '2026-10-01';

const EVENT_CLICKS_BY_USER = `
    SELECT
        e.event_id,
        e.title,
        e.start_datetime::date AS event_date,
            COUNT(c.click_id) AS clicks
    FROM events e
             JOIN published_events pe
                  ON e.event_id = pe.event_id
                      AND pe.tracking_code IS NOT NULL
                      AND pe.status = 'submitted'
             LEFT JOIN tracking_clicks c
                       ON c.published_event_id = pe.published_event_id
    WHERE e.user_id = $1
      AND e.created_at >= $2
      AND EXISTS (
        SELECT 1
        FROM promote_orders po
        WHERE po.event_id = e.event_id
          AND po.payment_completed_at IS NOT NULL
    )
    GROUP BY
        e.event_id,
        e.title,
        e.start_datetime
    ORDER BY clicks DESC
`;

const EVENT_CLICKS_BY_USER_30_DAYS = `
    SELECT
        e.event_id,
        e.title,
        e.start_datetime::date AS event_date,
            COUNT(c.click_id) AS clicks
    FROM events e
             JOIN published_events pe
                  ON e.event_id = pe.event_id
                      AND pe.tracking_code IS NOT NULL
                      AND pe.date_published >= NOW() - INTERVAL '30 days'
                      AND pe.status = 'submitted'
        LEFT JOIN tracking_clicks c
    ON c.published_event_id = pe.published_event_id
        AND c.clicked_at >= NOW() - INTERVAL '30 days'
    WHERE e.user_id = $1
      AND e.created_at >= $2
      AND EXISTS (
        SELECT 1
        FROM promote_orders po
        WHERE po.event_id = e.event_id
      AND po.payment_completed_at IS NOT NULL
        )
    GROUP BY
        e.event_id,
        e.title,
        e.start_datetime
    ORDER BY clicks DESC
`;

const ALL_EVENT_CLICKS = `
    SELECT
        e.event_id,
        e.title,
        e.start_datetime::date AS event_date,
            COUNT(c.click_id) AS clicks
    FROM events e
             JOIN published_events pe
                  ON e.event_id = pe.event_id
                      AND pe.tracking_code IS NOT NULL
                      AND pe.status = 'submitted'
             LEFT JOIN tracking_clicks c
                       ON c.published_event_id = pe.published_event_id
    WHERE e.created_at >= $1
      AND EXISTS (
        SELECT 1
        FROM promote_orders po
        WHERE po.event_id = e.event_id
          AND po.payment_completed_at IS NOT NULL
    )
    GROUP BY
        e.event_id,
        e.title,
        e.start_datetime
    ORDER BY clicks DESC
`;

const ALL_EVENT_CLICKS_30_DAYS = `
    SELECT
        e.event_id,
        e.title,
        e.start_datetime::date AS event_date,
            COUNT(c.click_id) AS clicks
    FROM events e
             JOIN published_events pe
                  ON e.event_id = pe.event_id
                      AND pe.tracking_code IS NOT NULL
                      AND pe.date_published >= NOW() - INTERVAL '30 days'
                      AND pe.status = 'submitted'
        LEFT JOIN tracking_clicks c
    ON c.published_event_id = pe.published_event_id
        AND c.clicked_at >= NOW() - INTERVAL '30 days'
    WHERE e.created_at >= $1
      AND EXISTS (
        SELECT 1
        FROM promote_orders po
        WHERE po.event_id = e.event_id
      AND po.payment_completed_at IS NOT NULL
        )
    GROUP BY
        e.event_id,
        e.title,
        e.start_datetime
    ORDER BY clicks DESC
`;

interface EventClick {
    event_id: string;
    title: string;
    event_date: string;
    clicks: number;
}

function getMedianClicks(events: EventClick[]) {
    console.log(`[adminController] getMedianClicks: events.length=${events?.length}`);
    if (!events || events.length === 0) return 0;

    // 1. Extract clicks and sort ascending (lowest to highest)
    const sortedClicks = events
        .map(event => event.clicks)
        .sort((a, b) => a - b);

    console.log(`[adminController] sortedClicks.length=${sortedClicks?.length}`);

    // 2. Find the middle index
    const mid = Math.floor(sortedClicks.length / 2);

    // 3. Return middle value (if odd) or average of two middle values (if even)
    if (sortedClicks.length % 2 !== 0) {
        console.log(`[adminController] mid=` + sortedClicks[mid]);
        return sortedClicks[mid];
    } else {
        console.log(`[adminController] sorted clicks=${JSON.stringify(sortedClicks)}`);
        console.log(`[adminController] mid2=` + sortedClicks[mid -1] + "," +sortedClicks[mid] );

        return (Number(sortedClicks[mid - 1] || 0) + Number(sortedClicks[mid] || 0)) / 2;
    }
}

export const getEventClicksSummaryStats = async (req: Request, resp: Response) => {
    const { user_id } = req.params;
    const { window } = req.query;

    try {
        let result = null;
        if(user_id){
            result = await pool.query(window? EVENT_CLICKS_BY_USER_30_DAYS : EVENT_CLICKS_BY_USER,
                [user_id, EVENT_CLICKS_TRACKING_START_DATE]);
        }else{
            result = await pool.query(window ? ALL_EVENT_CLICKS_30_DAYS : ALL_EVENT_CLICKS,
                [EVENT_CLICKS_TRACKING_START_DATE]);
        }

        const allClicks: EventClick[] = result.rows;
        const topTenClicks = allClicks.slice(0, 10);

        const avgAllSum = allClicks.reduce((sum, item) => sum + Number(item.clicks || 0), 0 );
        const avgAll =  avgAllSum / allClicks.length;
        const avgTopTenSum = topTenClicks.reduce((sum, item) => sum + Number(item.clicks || 0), 0 );
        const avgTopTen = avgTopTenSum / topTenClicks.length;
        const medianAll = getMedianClicks(allClicks);

        resp.json({averageClicksTopTen: avgTopTen, averageClicksAll: avgAll, medianClicksAll: medianAll});

    } catch (error) {

        console.error(error);
        resp.status(500).json({
            error: "Unable to retrieve clicks"
        });
    }
}

export const getEventClicksTop10 = async (req: Request, resp: Response) => {
    const { user_id } = req.params;
    const { window } = req.query;

    try {
        let result = null;
        if(user_id){
            result = await pool.query(window? EVENT_CLICKS_BY_USER_30_DAYS + " LIMIT 10;" : EVENT_CLICKS_BY_USER + " LIMIT 10;", [user_id, EVENT_CLICKS_TRACKING_START_DATE]);
        }else{
            result = await pool.query(window ? ALL_EVENT_CLICKS_30_DAYS + " LIMIT 10;" : ALL_EVENT_CLICKS + " LIMIT 10;",  [EVENT_CLICKS_TRACKING_START_DATE]);
        }

        resp.json(result.rows);

    } catch (error) {

        console.error(error);
        resp.status(500).json({
            error: "Unable to retrieve clicks"
        });
    }
}

export const getProOrders = async (req: Request, resp: Response) => {
    try {
        const result = await pool.query(`
            SELECT o.*, e.image, e.title, e.start_datetime, u.first_name, u.last_name, u.email
            FROM promote_orders o
                     left join events e on e.event_id = o.event_id
                     left join users u on u.user_id = e.user_id
            WHERE o.promote_selection  = 'PRO'
            AND e.deleted_at is NULL
            AND e.start_datetime >= NOW()
            ORDER BY o.created_at ASC
        `);
        resp.json(result.rows);

    } catch (error) {

        console.error(error);
        resp.status(500).json({
            error: "Unable to retrieve PRO orders"
        });
    }
}

export const getProOrdersCount = async (req: Request, resp: Response) => {
    try {
        const result = await pool.query(`
            SELECT count(o.*)
            FROM promote_orders o
                     JOIN events e on e.event_id = o.event_id
            WHERE o.promote_selection  = 'PRO'
              AND o.order_fulfilled_at is NULL
              AND e.deleted_at is NULL
              AND e.start_datetime >= NOW()
        `);
        resp.json(result.rows[0]);

    } catch (error) {

        console.error(error);
        resp.status(500).json({
            error: "Unable to retrieve PRO orders count"
        });
    }
}

export const fulfillProOrder = async (req: Request, resp: Response) => {
    const { order_id } = req.body;
    try {
        const result = await pool.query(`
            UPDATE promote_orders
            SET order_fulfilled_at = NOW()
            WHERE order_id = $1
        `,
            [order_id]);
        resp.json(result.rows);

    } catch (error) {

        console.error(error);
        resp.status(500).json({
            error: "Unable to update PRO orders"
        });
    }
}

export const updateFulfillmentLog = async (req: Request, resp: Response) => {
    const {event_id, order_id, worker_user_id} = req.body;

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        // record/update the individual platform fulfillment
        await client.query(`
            INSERT INTO fulfillment_log (
                order_id,
                worker_user_id
            )
            VALUES ($1, $2)
                ON CONFLICT (order_id, worker_user_id)
                DO UPDATE SET
                last_updated_at = NOW();
        `,
            [order_id, worker_user_id]);

        // determine whether anything remains
        const result = await client.query(
            `
        SELECT COUNT(*)::int AS remaining
        FROM published_events
        WHERE event_id = $1
          AND status != 'submitted'
        `,
            [event_id]
        );

        if (result.rows[0].remaining === 0) {
            await client.query(
                `
            UPDATE promote_orders
            SET
                order_fulfilled_at = NOW(),
                order_fulfilled_by = $1
            WHERE order_id = $2
              AND order_fulfilled_at IS NULL
            `,
                [worker_user_id, order_id]
            );
        }

        await client.query("COMMIT");
        resp.json(result.rows);

    } catch (error) {
        await client.query("ROLLBACK");

        console.error(error);
        resp.status(500).json({
            error: "Unable to update fulfillment log"
        });
    } finally {
        client.release();
    }
}
